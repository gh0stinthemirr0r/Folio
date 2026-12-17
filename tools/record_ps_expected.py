"""Records what Ghostscript makes of the PostScript fixtures, so that the tests can hold Folio to it with no Ghostscript around:
what a program prints, for language.ps, and how dark each cell of a coarse grid over each page is, for the others.
Usage: python tools/record_ps_expected.py <gs> <pydeps> <fixture folder>
"""
import glob, json, os, subprocess, sys, tempfile

gs, pydeps, folder = sys.argv[1:4]
sys.path.insert(0, pydeps)
from PIL import Image

COLS, ROWS, DPI = 12, 16, 36
out = {}
for path in sorted(glob.glob(os.path.join(os.path.abspath(folder), '*.ps'))):
    name = os.path.splitext(os.path.basename(path))[0]
    with tempfile.TemporaryDirectory() as tmp:
        if name == 'language':
            r = subprocess.run([gs, '-q', '-dNOPAUSE', '-dBATCH', '-dNOSAFER', '-sDEVICE=nullpage', path], capture_output=True, cwd=tmp)
            with open(os.path.join(folder, 'language.expected.txt'), 'wb') as f:
                f.write(r.stdout.replace(b'\r\n', b'\n'))
            continue
        subprocess.run([gs, '-q', '-dNOPAUSE', '-dBATCH', '-dNOSAFER', f'-r{DPI}', '-dGraphicsAlphaBits=4', '-dTextAlphaBits=4', '-sDEVICE=pnggray', f'-sOutputFile={tmp}/%03d.png', path], capture_output=True, check=True)
        pages = []
        for png in sorted(glob.glob(tmp + '/*.png')):
            im = Image.open(png).convert('L')
            w, h = im.size
            data = im.tobytes()
            grid = []
            for row in range(ROWS):
                for col in range(COLS):
                    x0, x1 = col * w // COLS, (col + 1) * w // COLS
                    y0, y1 = row * h // ROWS, (row + 1) * h // ROWS
                    total = sum(sum(data[y * w + x0:y * w + x1]) for y in range(y0, y1))
                    grid.append(round(total / max(1, (x1 - x0) * (y1 - y0))))
            pages.append({'width': w, 'height': h, 'grid': grid})
        out[name] = pages
with open(os.path.join(folder, 'expected.json'), 'w', encoding='utf8') as f:
    json.dump({'cols': COLS, 'rows': ROWS, 'dpi': DPI, 'files': out}, f, separators=(',', ':'))
print({k: len(v) for k, v in out.items()})
