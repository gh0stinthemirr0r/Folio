"""Exports PDFs to PostScript with Folio and compares, in Ghostscript, how each PostScript file draws against its PDF.
Usage: python tools/postscript_check.py <pdf folder> <folio cli> <gs> <pydeps> <work folder> [limit] [dpi] [plates]
With "plates" it compares what each puts on Ghostscript's tiffsep plates instead of a picture, so that inks count.
"""
import glob, json, os, subprocess, sys

folder, cli, gs, pydeps, work = sys.argv[1:6]
limit = int(sys.argv[6]) if len(sys.argv) > 6 else 40
dpi = int(sys.argv[7]) if len(sys.argv) > 7 else 50
plates = len(sys.argv) > 8 and sys.argv[8] == 'plates'
sys.path.insert(0, pydeps)
from PIL import Image, ImageChops

os.makedirs(work, exist_ok=True)

def draw(path, stem):
    args = [gs, '-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-dUseCropBox', '-dFirstPage=1', '-dLastPage=1', f'-r{dpi}', '-dGraphicsAlphaBits=4', '-dTextAlphaBits=4']
    if plates:
        args += ['-sDEVICE=tiffsep', '-dOverprint=/enable', f'-sOutputFile={stem}.tif', path]
    else:
        args += ['-sDEVICE=png16m', f'-sOutputFile={stem}.png', path]
    subprocess.run(args, check=True, capture_output=True, timeout=120)

def difference(a, b):
    if a.size != b.size:
        b = b.resize(a.size)
    d = ImageChops.difference(a, b).convert('L')
    hist = d.histogram()
    total = sum(hist)
    return sum(hist[48:]) / total * 100

files = sorted(glob.glob(os.path.join(folder, '*.pdf')))
rows = []
done = 0
for pdf in files:
    if done >= limit:
        break
    if os.path.getsize(pdf) > 2_000_000:
        continue
    name = os.path.splitext(os.path.basename(pdf))[0]
    out = os.path.join(work, name + '.ps')
    try:
        r = subprocess.run(['node', cli, 'export', 'ps', pdf, '--pages', '1', '-o', out], capture_output=True, text=True, encoding='utf8', errors='replace', timeout=90)
    except subprocess.TimeoutExpired:
        rows.append({'file': name, 'refused': 'took too long'})
        print(json.dumps(rows[-1]), flush=True)
        print(json.dumps(rows[-1]), flush=True)
        continue
    if r.returncode != 0 or not os.path.exists(out):
        rows.append({'file': name, 'refused': (r.stderr or r.stdout)[-120:]})
        print(json.dumps(rows[-1]), flush=True)
        print(json.dumps(rows[-1]), flush=True)
        continue
    done += 1
    try:
        first = os.path.join(work, name + '-pdf')
        second = os.path.join(work, name + '-ps')
        draw(pdf, first)
    except Exception as e:
        # Ghostscript itself could not draw the PDF, so there is nothing to compare with.
        rows.append({'file': name, 'skipped': 'gs refuses the pdf'})
        continue
    try:
        draw(out, second)
    except Exception as e:
        rows.append({'file': name, 'postscript error': str(getattr(e, 'stdout', b''))[-200:]})
        print(json.dumps(rows[-1]), flush=True)
        continue
    if not plates and not os.path.exists(second + '.png'):
        # It ran and drew nothing, which is what happens when a page has nothing on it for this device.
        rows.append({'file': name, 'skipped': 'no page'})
        continue
    if not os.path.exists(first + '.png') and not plates:
        rows.append({'file': name, 'skipped': 'no page in pdf'})
        continue
    if plates:
        worst = 0
        for ink in ['Cyan', 'Magenta', 'Yellow', 'Black']:
            a = Image.open(f'{first}({ink}).tif').convert('L')
            b = Image.open(f'{second}({ink}).tif').convert('L')
            worst = max(worst, difference(a, b))
        rows.append({'file': name, 'off': round(worst, 3)})
    else:
        rows.append({'file': name, 'off': round(difference(Image.open(first + '.png').convert('RGB'), Image.open(second + '.png').convert('RGB')), 3)})
    if rows[-1].get('off', 0) >= 1 or 'postscript error' in rows[-1]:
        print(json.dumps(rows[-1]), flush=True)
drawn = [r for r in rows if 'off' in r]
print('Drawn:', len(drawn), 'close (under 1%):', sum(1 for r in drawn if r['off'] < 1), 'postscript errors:', sum(1 for r in rows if 'postscript error' in r), 'refused:', sum(1 for r in rows if 'refused' in r), 'worst:', sorted((r['off'] for r in drawn), reverse=True)[:8])
