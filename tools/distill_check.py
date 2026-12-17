"""Compares Folio's built-in PostScript interpreter with Ghostscript: Ghostscript draws the PostScript itself, Folio turns it into a
PDF, Ghostscript draws that PDF, and the two pictures are compared. Ghostscript draws both, so what differs is what the interpreter did.
Usage: python tools/distill_check.py <folder or list of .ps/.eps> <folio cli> <gs> <pydeps> <work folder> [limit] [dpi] [start]
Every page is drawn and compared. A row is printed for each file that is off by 1% or more on a page, or that fails.
"""
import glob, json, os, subprocess, sys, time

folder, cli, gs, pydeps, work = sys.argv[1:6]
limit = int(sys.argv[6]) if len(sys.argv) > 6 else 40
dpi = int(sys.argv[7]) if len(sys.argv) > 7 else 50
start = int(sys.argv[8]) if len(sys.argv) > 8 else 0
sys.path.insert(0, pydeps)
from PIL import Image, ImageChops

Image.MAX_IMAGE_PIXELS = None
os.makedirs(work, exist_ok=True)


def draw(path, stem):
    """Every page, and how far it got."""
    for old in glob.glob(glob.escape(stem) + '-*.png'):
        os.remove(old)
    r = subprocess.run([gs, '-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', f'-r{dpi}', '-dGraphicsAlphaBits=4', '-dTextAlphaBits=4', '-sDEVICE=png16m', f'-sOutputFile={stem}-%03d.png', path], capture_output=True, timeout=240)
    return sorted(glob.glob(glob.escape(stem) + '-*.png')), r.returncode, (r.stdout or b'').decode('latin1')


def difference(a, b):
    if a.size != b.size:
        b = b.resize(a.size)
    d = ImageChops.difference(a, b).convert('L')
    hist = d.histogram()
    return sum(hist[48:]) / sum(hist) * 100


if os.path.isdir(folder):
    files = sorted(glob.glob(os.path.join(folder, '*.ps')) + glob.glob(os.path.join(folder, '*.eps')))
else:
    with open(folder, encoding='utf8') as f:
        files = [line.strip() for line in f if line.strip()]
files = files[start:]
rows = []
for path in files:
    if len(rows) >= limit:
        break
    name = os.path.splitext(os.path.basename(path))[0]
    stem = os.path.join(work, name)
    try:
        direct, code, out = draw(path, stem + '-gs')
    except subprocess.TimeoutExpired:
        continue
    if not direct or code != 0:
        # Nothing to compare with if Ghostscript itself could not run it, or it stopped with an error.
        rows.append({'file': name, 'skipped': 'gs refuses it', 'why': out[:120]})
        continue
    pdf = stem + '.pdf'
    if os.path.exists(pdf):
        os.remove(pdf)
    began = time.time()
    try:
        r = subprocess.run(['node', cli, 'create', 'distill', '--file', path, '-o', pdf, '--json'], capture_output=True, text=True, encoding='utf8', errors='replace', timeout=300)
    except subprocess.TimeoutExpired:
        rows.append({'file': name, 'failed': 'took too long'})
        print(json.dumps(rows[-1]), flush=True)
        continue
    took = round(time.time() - began, 1)
    if r.returncode != 0 or not os.path.exists(pdf):
        rows.append({'file': name, 'failed': (r.stderr or r.stdout)[-300:]})
        print(json.dumps(rows[-1]), flush=True)
        continue
    error = None
    try:
        error = (json.loads(r.stdout).get('report') or {}).get('error')
    except Exception:
        pass
    try:
        ours, code2, out2 = draw(pdf, stem + '-pdf')
    except subprocess.TimeoutExpired:
        rows.append({'file': name, 'failed': 'gs took too long on the pdf'})
        print(json.dumps(rows[-1]), flush=True)
        continue
    if not ours:
        rows.append({'file': name, 'failed': 'gs drew nothing from the pdf', 'interpreter error': error, 'why': out2[:200]})
        print(json.dumps(rows[-1]), flush=True)
        continue
    worst = 0
    sizes = None
    for x, y in zip(direct, ours):
        a = Image.open(x).convert('RGB')
        b = Image.open(y).convert('RGB')
        if a.size != b.size:
            sizes = [a.size, b.size]
        worst = max(worst, difference(a, b))
    row = {'file': name, 'off': round(worst, 3), 'seconds': took, 'pages': [len(direct), len(ours)] if len(direct) != len(ours) else None, 'size': sizes, 'interpreter error': error, 'pdf complaint': out2[:120] if out2 else None}
    rows.append({k: v for k, v in row.items() if v is not None})
    if row['off'] >= 1 or error or sizes or out2 or row['pages']:
        print(json.dumps(rows[-1]), flush=True)
    for x in direct + ours:
        os.remove(x)
    if os.path.exists(pdf):
        os.remove(pdf)

drawn = [r for r in rows if 'off' in r]
print('Files:', len(rows), 'drawn:', len(drawn), 'close (under 1%):', sum(1 for r in drawn if r['off'] < 1), 'page counts differ:', sum(1 for r in drawn if 'pages' in r), 'with interpreter errors:', sum(1 for r in rows if r.get('interpreter error')), 'failed:', sum(1 for r in rows if 'failed' in r), 'gs refused:', sum(1 for r in rows if 'skipped' in r), 'worst:', sorted((r['off'] for r in drawn), reverse=True)[:8], 'slowest:', sorted((r.get('seconds', 0) for r in drawn), reverse=True)[:5])
