"""Holds the open fonts Folio ships to the fonts they stand in for: for each pair, every character both have, the advance
widths compared as fractions of the em, read with fontTools, which shares nothing with Folio. Windows' fonts are read
where they are installed; nothing is copied from them.

Usage: python -I tools/font_metrics_check.py <pydeps with fontTools> <folder of Folio's fonts> [Windows fonts folder]
"""
import json, os, sys

pydeps, ours = sys.argv[1:3]
# UTF-8 whatever the console's code page, which run with -I Python takes from Windows and not from PYTHONIOENCODING.
sys.stdout.reconfigure(encoding='utf-8')
windows = sys.argv[3] if len(sys.argv) > 3 else os.path.join(os.environ.get('WINDIR', 'C:/Windows'), 'Fonts')
sys.path.insert(0, pydeps)
from fontTools.ttLib import TTFont, TTCollection

PAIRS = [
    ('Arial', 'arial.ttf', 'LiberationSans-Regular.ttf'),
    ('Arial Bold', 'arialbd.ttf', 'LiberationSans-Bold.ttf'),
    ('Arial Italic', 'ariali.ttf', 'LiberationSans-Italic.ttf'),
    ('Arial Bold Italic', 'arialbi.ttf', 'LiberationSans-BoldItalic.ttf'),
    ('Times New Roman', 'times.ttf', 'LiberationSerif-Regular.ttf'),
    ('Times New Roman Bold', 'timesbd.ttf', 'LiberationSerif-Bold.ttf'),
    ('Times New Roman Italic', 'timesi.ttf', 'LiberationSerif-Italic.ttf'),
    ('Times New Roman Bold Italic', 'timesbi.ttf', 'LiberationSerif-BoldItalic.ttf'),
    ('Courier New', 'cour.ttf', 'LiberationMono-Regular.ttf'),
    ('Courier New Bold', 'courbd.ttf', 'LiberationMono-Bold.ttf'),
    ('Calibri', 'calibri.ttf', 'Carlito-Regular.ttf'),
    ('Calibri Bold', 'calibrib.ttf', 'Carlito-Bold.ttf'),
    ('Calibri Italic', 'calibrii.ttf', 'Carlito-Italic.ttf'),
    ('Calibri Bold Italic', 'calibriz.ttf', 'Carlito-BoldItalic.ttf'),
    ('Cambria', 'cambria.ttc', 'Caladea-Regular.ttf'),
    ('Cambria Bold', 'cambriab.ttf', 'Caladea-Bold.ttf'),
    ('Cambria Italic', 'cambriai.ttf', 'Caladea-Italic.ttf'),
    ('Cambria Bold Italic', 'cambriaz.ttf', 'Caladea-BoldItalic.ttf'),
    ('Century Schoolbook', 'CENSCBK.TTF', 'texgyreschola-regular.otf'),
    ('Century Schoolbook Bold', 'SCHLBK.TTF', 'texgyreschola-bold.otf'),
    ('Century', 'CENTURY.TTF', 'texgyreschola-regular.otf'),
    ('Book Antiqua', 'BKANT.TTF', 'texgyrepagella-regular.otf'),
    ('Palatino Linotype', 'pala.ttf', 'texgyrepagella-regular.otf'),
    ('Palatino Linotype Bold', 'palab.ttf', 'texgyrepagella-bold.otf'),
]


def shipped(name):
    """Folio's own copy of a font, wherever under its folder it is kept: each family has a folder of its own."""
    for folder, _, files in os.walk(ours):
        if name in files:
            return os.path.join(folder, name)
    return os.path.join(ours, name)


def load(path):
    if path.lower().endswith('.ttc'):
        return TTCollection(path).fonts[0]
    return TTFont(path, lazy=True)


def advances(font):
    upem = font['head'].unitsPerEm
    cmap = font.getBestCmap()
    hmtx = font['hmtx']
    return {cp: hmtx[g][0] / upem for cp, g in cmap.items()}


# The characters ordinary documents use: Windows' Western set.
WESTERN = [c for c in range(0x20, 0x7f)] + [c for c in range(0xa0, 0x100)] + [0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2026, 0x20ac, 0x2122]
report = []
for label, theirs, mine in PAIRS:
    a_path = os.path.join(windows, theirs)
    b_path = shipped(mine)
    if not os.path.exists(a_path) or not os.path.exists(b_path):
        report.append({'pair': label, 'skipped': 'not installed here' if not os.path.exists(a_path) else 'not shipped'})
        continue
    a = advances(load(a_path))
    b = advances(load(b_path))
    both = [c for c in WESTERN if c in a and c in b]
    same = sum(1 for c in both if abs(a[c] - b[c]) < 0.0005)
    worst = max((abs(a[c] - b[c]), chr(c)) for c in both) if both else (0, '')
    # How far a line of ordinary text drifts: the alphabet, digits and punctuation, set once.
    line = [c for c in both if 0x20 <= c < 0x7f]
    drift = sum(b[c] - a[c] for c in line) / max(1e-9, sum(a[c] for c in line))
    report.append({'pair': label, 'shipped': mine, 'characters': len(both), 'sameWidth': same, 'sameShare': round(same / max(1, len(both)) * 100, 2), 'worst': [round(worst[0], 4), worst[1]], 'lineDrift': round(drift * 100, 3)})
print(json.dumps(report, indent=1, ensure_ascii=False))
