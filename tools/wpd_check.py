"""Reads WordPerfect files the way LibreOffice does, to check what Folio writes: LibreOffice's WordPerfect import turns each
into OpenDocument, and this reports what came through: the paragraphs' text, fonts and sizes, bold, italic and
underlined spans, alignment, tables with their cells, the header and footer, page numbering, footnotes, and the page's
size and margins. With a PDF beside each, it also says how many of the PDF's words the WordPerfect file holds.

Usage: python -I tools/wpd_check.py <soffice.exe> <work folder> <file.wpd>... [--pdf <pydeps>]

With --pdf, each file.wpd is compared with the PDF of the same name in the same folder, read by pdfminer from
<pydeps>. Prints one JSON object for each file.
"""
import json
import os
import re
import subprocess
import sys
import zipfile
import xml.etree.ElementTree as ET
from collections import Counter

sys.stdout.reconfigure(encoding='utf-8')
soffice, work = sys.argv[1], os.path.abspath(sys.argv[2])
args = sys.argv[3:]
pydeps = None
if '--pdf' in args:
    i = args.index('--pdf')
    pydeps = args[i + 1]
    del args[i:i + 2]
    sys.path.insert(0, pydeps)
os.makedirs(work, exist_ok=True)
profile = 'file:///' + os.path.join(work, 'lo-profile').replace('\\', '/')

NS = {
    'office': 'urn:oasis:names:tc:opendocument:xmlns:office:1.0', 'text': 'urn:oasis:names:tc:opendocument:xmlns:text:1.0',
    'style': 'urn:oasis:names:tc:opendocument:xmlns:style:1.0', 'fo': 'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0',
    'table': 'urn:oasis:names:tc:opendocument:xmlns:table:1.0',
}
q = lambda tag: '{%s}%s' % (NS[tag.split(':')[0]], tag.split(':')[1])


def text_of(el, skip_notes=True):
    out = []
    def walk(e):
        if skip_notes and e.tag == q('text:note'):
            return
        if e.tag == q('text:s'):
            out.append(' ' * int(e.get(q('text:c'), '1')))
        elif e.tag in (q('text:tab'), q('text:line-break')):
            out.append(' ')
        if e.text:
            out.append(e.text)
        for c in e:
            walk(c)
            if c.tail:
                out.append(c.tail)
        if e.tag in (q('text:p'), q('text:h'), q('table:table-cell')):
            out.append(' ')
    walk(el)
    return ''.join(out)


def read_odt(path):
    with zipfile.ZipFile(path) as z:
        content = ET.fromstring(z.read('content.xml'))
        styles = ET.fromstring(z.read('styles.xml'))
    # Every automatic and named style's text and paragraph properties, as LibreOffice wrote them.
    props = {}
    for root in (content, styles):
        for st in root.iter(q('style:style')):
            name = st.get(q('style:name'))
            d = {}
            parent = st.get(q('style:parent-style-name'))
            if parent:
                d['parent'] = parent
            tp = st.find('style:text-properties', NS)
            if tp is not None:
                for k in ('style:font-name', 'fo:font-size', 'fo:font-weight', 'fo:font-style', 'style:text-underline-style', 'fo:color', 'style:text-position'):
                    v = tp.get(q(k))
                    if v:
                        d[k.split(':')[1]] = v
            pp = st.find('style:paragraph-properties', NS)
            if pp is not None:
                for k in ('fo:text-align', 'fo:margin-left', 'fo:text-indent', 'fo:margin-bottom', 'fo:line-height'):
                    v = pp.get(q(k))
                    if v:
                        d[k.split(':')[1]] = v
            props[name] = d
    body = content.find('office:body/office:text', NS)
    paragraphs, spans, tables, notes = [], Counter(), [], []
    fonts = Counter()
    def look(name):
        d, seen = {}, set()
        while name and name not in seen:
            seen.add(name)
            s = props.get(name, {})
            for k, v in s.items():
                d.setdefault(k, v)
            name = s.get('parent')
        return d
    for p in body.iter():
        if p.tag in (q('text:p'), q('text:h')):
            t = text_of(p).strip()
            if t:
                d = look(p.get(q('text:style-name')))
                paragraphs.append({'text': t, 'align': d.get('text-align'), 'font': d.get('font-name'), 'size': d.get('font-size'), 'left': d.get('margin-left'), 'indent': d.get('text-indent')})
                if d.get('font-name'):
                    fonts[d['font-name']] += len(t)
                # Formatting over the whole paragraph is in its own style rather than in spans.
                if d.get('font-weight') == 'bold':
                    spans['bold'] += 1
                if d.get('font-style') == 'italic':
                    spans['italic'] += 1
            for sp in p.iter(q('text:span')):
                d = look(sp.get(q('text:style-name')))
                t = text_of(sp).strip()
                if not t:
                    continue
                if d.get('font-weight') == 'bold':
                    spans['bold'] += 1
                if d.get('font-style') == 'italic':
                    spans['italic'] += 1
                if d.get('text-underline-style') not in (None, 'none'):
                    spans['underline'] += 1
                if (d.get('text-position') or '').startswith('super'):
                    spans['superscript'] += 1
                if d.get('font-name'):
                    fonts[d['font-name']] += len(t)
        elif p.tag == q('table:table'):
            rows = [[text_of(c).strip() for c in r.findall('table:table-cell', NS)] for r in p.iter(q('table:table-row'))]
            tables.append({'rows': len(rows), 'cols': max((len(r) for r in rows), default=0), 'cells': rows[:3]})
        elif p.tag == q('text:note'):
            notes.append(text_of(p.find('text:note-body', NS), skip_notes=False).strip())
    # The page as the document's first paragraph sets it: its master page, and that page's layout.
    master = 'Standard'
    for root in (content, styles):
        for st in root.iter(q('style:style')):
            if st.get(q('style:master-page-name')):
                master = st.get(q('style:master-page-name'))
                break
        else:
            continue
        break
    layout_name = next((mp.get(q('style:page-layout-name')) for mp in styles.iter(q('style:master-page')) if mp.get(q('style:name')) == master), None)
    page = {}
    for pl in styles.iter(q('style:page-layout')):
        pp = pl.find('style:page-layout-properties', NS)
        if pp is not None and (pl.get(q('style:name')) == layout_name or not page):
            page = {k.split(':')[1]: pp.get(q(k)) for k in ('fo:page-width', 'fo:page-height', 'fo:margin-top', 'fo:margin-bottom', 'fo:margin-left', 'fo:margin-right')}
    header, footer, numbering = '', '', False
    for mp in styles.iter(q('style:master-page')):
        if mp.get(q('style:name')) != master:
            continue
        h = mp.find('style:header', NS)
        f = mp.find('style:footer', NS)
        if h is not None:
            header = text_of(h).strip()
            numbering = numbering or h.find('.//text:page-number', NS) is not None
        if f is not None:
            footer = text_of(f).strip()
            numbering = numbering or f.find('.//text:page-number', NS) is not None
    numbering = numbering or body.find('.//text:page-number', NS) is not None
    words = Counter(w.lower() for p in paragraphs for w in re.findall(r"[\w$%.,'-]+", p['text']))
    for t in tables:
        pass
    return {'paragraphs': len(paragraphs), 'first': [{k: v for k, v in p.items() if v} | {'text': p['text'][:50]} for p in paragraphs[:3]], 'aligns': dict(Counter(p['align'] or 'start' for p in paragraphs)), 'fonts': dict(fonts.most_common(4)),
            'spans': dict(spans), 'tables': tables, 'footnotes': notes, 'header': header, 'footer': footer, 'pageNumbering': numbering, 'page': page}, words, body


for wpd in args:
    name = os.path.splitext(os.path.basename(wpd))[0]
    r = subprocess.run([soffice, f'-env:UserInstallation={profile}', '--headless', '--norestore', '--convert-to', 'odt', '--outdir', work, os.path.abspath(wpd)], capture_output=True, timeout=600)
    odt = os.path.join(work, name + '.odt')
    row = {'file': os.path.basename(wpd)}
    if not os.path.exists(odt):
        row['error'] = (r.stderr or r.stdout).decode('utf8', 'replace')[-300:]
        print(json.dumps(row), flush=True)
        continue
    summary, words, body = read_odt(odt)
    row.update(summary)
    if pydeps:
        pdf = os.path.splitext(os.path.abspath(wpd))[0] + '.pdf'
        if os.path.exists(pdf):
            from pdfminer.high_level import extract_text, extract_pages
            # Page numbers and the note marks glued to words are numbered by WordPerfect itself, so numbers alone are
            # left out of the count, and the header and footer count once on every page, as they print.
            def counted(text):
                words = (re.sub(r'(?<=[a-z])\d{1,3}(?=[.,;:]?$)', '', w.lower()) for w in re.findall(r"[\w$%.,'-]+", text))
                return Counter(w for w in words if w and not re.fullmatch(r'[\d.,-]*\d[\d.,-]*', w) or (w and re.search(r'\d\.\d', w)))
            pages = sum(1 for _ in extract_pages(pdf))
            source = counted(extract_text(pdf))
            all_words = counted(text_of(body, skip_notes=False))
            for part in (summary['header'], summary['footer']):
                for w, n in counted(part).items():
                    all_words[w] += n * pages
            total = sum(source.values())
            row['wordsShared'] = round(sum((source & all_words).values()) / total * 100, 1) if total else None
            row['missingWords'] = [w for w, _ in (source - all_words).most_common(12)]
    os.remove(odt)
    print(json.dumps(row, ensure_ascii=False), flush=True)
