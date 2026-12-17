"""What a PostScript file's pdfmarks came to, read with pikepdf, for Folio's PDF and for one from Ghostscript's pdfwrite side by side.
Usage: python tools/pdfmark_check.py <file.ps> <folio cli> <gs> <pydeps> <work folder>
Prints each thing that differs. Producer, dates and the like are expected to.
"""
import json, os, subprocess, sys

source, cli, gs, pydeps, work = sys.argv[1:6]
sys.path.insert(0, pydeps)
import pikepdf

os.makedirs(work, exist_ok=True)


def text(v):
    return str(v) if isinstance(v, (pikepdf.String, pikepdf.Name)) else v


def plain(v, pdf, depth=0):
    if depth > 6:
        return '...'
    if isinstance(v, pikepdf.Name):
        return str(v)
    if isinstance(v, pikepdf.String):
        return str(v)
    if isinstance(v, pikepdf.Array):
        return [plain(x, pdf, depth + 1) for x in v]
    if isinstance(v, pikepdf.Dictionary):
        if v.get('/Type') == '/Page':
            return f'page {page_number(v, pdf)}'
        # A destination held in a dictionary is the same destination.
        if list(v.keys()) == ['/D']:
            return plain(v['/D'], pdf, depth + 1)
        return {k: plain(v[k], pdf, depth + 1) for k in sorted(v.keys()) if k not in ('/Parent', '/Next', '/Prev', '/First', '/Last')}
    if isinstance(v, pikepdf.Stream):
        return {'stream': v.read_bytes().decode('latin1')[:60]}
    try:
        return round(float(v), 2)
    except Exception:
        return str(v)


def page_number(p, pdf):
    for i, q in enumerate(pdf.pages):
        if q.obj.objgen == p.objgen:
            return i + 1
    return '?'


def outline(item, pdf, out, level=0):
    while item is not None:
        out.append({'level': level, 'title': str(item.get('/Title', '')), 'count': plain(item.get('/Count', 0), pdf), 'dest': plain(item.get('/Dest'), pdf), 'action': plain(item.get('/A'), pdf)})
        if '/First' in item:
            outline(item['/First'], pdf, out, level + 1)
        item = item.get('/Next')


def summary(path):
    pdf = pikepdf.open(path)
    root = pdf.Root
    info = {k: str(v) for k, v in pdf.docinfo.items() if k not in ('/Producer', '/CreationDate', '/Creator') or k == '/Creator'}
    names = {}
    if '/Dests' in root:
        for k in root.Dests.keys():
            names[k] = plain(root.Dests[k], pdf)
    if '/Names' in root and '/Dests' in root.Names:
        def walk(node):
            if '/Names' in node:
                arr = list(node.Names)
                for i in range(0, len(arr), 2):
                    names['/' + str(arr[i])] = plain(arr[i + 1], pdf)
            for kid in node.get('/Kids', []):
                walk(kid)
        walk(root.Names.Dests)
    items = []
    if '/Outlines' in root and '/First' in root.Outlines:
        outline(root.Outlines.First, pdf, items)
    catalog = {k: plain(root[k], pdf) for k in root.keys() if k not in ('/Type', '/Pages', '/Outlines', '/Dests', '/Names', '/Metadata', '/ViewerPreferences', '/Threads')}
    threads = []
    for t in root.get('/Threads', []):
        beads = []
        first = t.F
        bead = first
        while True:
            beads.append({'page': plain(bead.P, pdf), 'rect': plain(bead.R, pdf)})
            bead = bead.N
            if bead.objgen == first.objgen:
                break
        threads.append({'info': plain(t.get('/I'), pdf), 'beads': beads})
    pages = []
    for p in pdf.pages:
        d = {k: plain(p.obj[k], pdf) for k in p.obj.keys() if k in ('/MediaBox', '/CropBox', '/TrimBox', '/BleedBox', '/ArtBox', '/Rotate', '/Tabs', '/MyPageKey', '/OnTheFirst') and not (k == '/Rotate' and int(p.obj[k]) == 0)}
        d['annots'] = []
        for a in p.obj.get('/Annots', []):
            d['annots'].append({k: plain(a[k], pdf) for k in sorted(a.keys()) if k not in ('/Type', '/P', '/AP', '/F', '/M', '/NM')})
        d['content ops'] = sorted(set(w for w in p.Contents.read_bytes().decode('latin1').split() if w in ('BMC', 'BDC', 'EMC', 'Do'))) if '/Contents' in p.obj and not isinstance(p.obj.Contents, pikepdf.Array) else None
        pages.append(d)
    return {'info': info, 'catalog': catalog, 'threads': threads, 'named': names, 'outline': items, 'pages': pages}


def differences(a, b, where=''):
    if isinstance(a, dict) and isinstance(b, dict):
        for k in sorted(set(a) | set(b)):
            if k not in a:
                yield f'{where}/{k}: only in Ghostscript: {json.dumps(b[k])[:200]}'
            elif k not in b:
                yield f'{where}/{k}: only in Folio: {json.dumps(a[k])[:200]}'
            else:
                yield from differences(a[k], b[k], f'{where}/{k}')
    elif isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            yield f'{where}: {len(a)} in Folio, {len(b)} in Ghostscript'
        for i, (x, y) in enumerate(zip(a, b)):
            yield from differences(x, y, f'{where}[{i}]')
    elif a != b:
        yield f'{where}: Folio {json.dumps(a)[:200]} / Ghostscript {json.dumps(b)[:200]}'


ours = os.path.join(work, 'folio.pdf')
theirs = os.path.join(work, 'gs.pdf')
r = subprocess.run(['node', cli, 'create', 'distill', '--file', source, '-o', ours, '--json'], capture_output=True, text=True, encoding='utf8', errors='replace')
print(r.stdout[:1200] if r.returncode == 0 else r.stderr[-800:])
r = subprocess.run([gs, '-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=pdfwrite', '-dNoOutputFonts=false', f'-sOutputFile={theirs}', source], capture_output=True)
print((r.stdout or b'').decode('latin1')[:600])
a = summary(ours)
b = summary(theirs)
count = 0
for line in differences(a, b):
    print(line)
    count += 1
print('differences:', count)
