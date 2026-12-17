"""Compares Folio's plates with Ghostscript's tiffsep device, which separates a PDF by itself.
Usage: python tools/separations_check.py <pdf folder> <folio plates folder> <gs executable> <pydeps> [dpi]
Folio's plates come from: folio production plates <pdf> --dpi <dpi> -o <folder>/<name>/
"""
import glob, json, os, subprocess, sys

folder, plates, gs, pydeps = sys.argv[1:5]
dpi = int(sys.argv[5]) if len(sys.argv) > 5 else 72
sys.path.insert(0, pydeps)
from PIL import Image

results = []
for pdf in sorted(glob.glob(os.path.join(folder, '*.pdf'))):
    name = os.path.splitext(os.path.basename(pdf))[0]
    work = os.path.join(plates, name, 'gs')
    os.makedirs(work, exist_ok=True)
    subprocess.run([gs, '-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=tiffsep', f'-r{dpi}', '-dOverprint=/enable', '-dGraphicsAlphaBits=1', '-dTextAlphaBits=1', f'-sOutputFile={os.path.join(work, "p.tif")}', pdf], check=True, capture_output=True)
    theirs = {}
    for f in glob.glob(os.path.join(work, 'p(*).tif')):
        ink = os.path.basename(f)[2:-5]
        theirs[ink] = Image.open(f).convert('L')
    mine = {}
    for f in glob.glob(os.path.join(plates, name, '*.png')):
        ink = os.path.basename(f)[len(name) + 1:-4].replace('_', ' ')
        mine[ink] = Image.open(f).convert('L')
    row = {'file': name, 'inks': {}}
    for ink in sorted(set(theirs) | set(mine)):
        a = mine.get(ink)
        b = theirs.get(ink)
        # A plate with nothing on it may be there on one side and not on the other.
        size = (a or b).size
        pa = a.tobytes() if a else bytes([255]) * (size[0] * size[1])
        pb = b.resize(size).tobytes() if b else bytes([255]) * (size[0] * size[1])
        if b and b.size != size:
            row['size'] = [size, b.size]
        total = len(pa)
        off = sum(1 for x, y in zip(pa, pb) if abs(x - y) > 12)
        far = sum(1 for x, y in zip(pa, pb) if abs(x - y) > 48)
        worst = max(abs(x - y) for x, y in zip(pa, pb))
        row['inks'][ink] = {'off': round(off / total * 100, 3), 'far': round(far / total * 100, 3), 'worst': worst, 'folio': bool(a), 'gs': bool(b)}
    results.append(row)
    print(name, json.dumps(row['inks']))
worst = max((v['far'] for r in results for v in r['inks'].values()), default=0)
print('Most of a plate more than a fifth of full ink away:', worst, '%')
