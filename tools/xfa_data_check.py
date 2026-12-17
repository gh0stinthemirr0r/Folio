"""Reads a filled form's XFA data with pikepdf and lxml, without Folio, and says where each value given is held: the
data node with that text, by its path. Folio writes field values into the XFA data of forms whose owner allows filling
only, since Acrobat shows the XFA data in place of the fields; this checks that each value is under the field's own
name. With --fields, it also lists each AcroForm field's value as pikepdf reads it.

Usage: python -I tools/xfa_data_check.py <pydeps> <file.pdf> [value]... [--fields]
"""
import json
import sys

pydeps, path = sys.argv[1], sys.argv[2]
wanted = [a for a in sys.argv[3:] if a != '--fields']
sys.path.insert(0, pydeps)
sys.stdout.reconfigure(encoding='utf-8')
import pikepdf
from lxml import etree

with pikepdf.open(path) as pdf:
    af = pdf.Root.get('/AcroForm')
    xfa = af.get('/XFA') if af is not None else None
    datasets = None
    if isinstance(xfa, pikepdf.Array):
        for i in range(0, len(xfa) - 1, 2):
            if str(xfa[i]) == 'datasets':
                datasets = xfa[i + 1].read_bytes()
    elif xfa is not None:
        datasets = xfa.read_bytes()
    fields = {}
    if '--fields' in sys.argv and af is not None:
        def walk(f, prefix=''):
            name = prefix + ('.' if prefix else '') + str(f.get('/T', ''))
            if '/Kids' in f and any('/T' in k for k in f.Kids):
                for k in f.Kids:
                    walk(k, name)
            elif '/V' in f:
                fields[name] = str(f.V)
        for f in af.Fields:
            walk(f)
report = {'xfa': datasets is not None, 'found': {}, 'notFound': []}
if datasets:
    parser = etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=True)
    root = etree.fromstring(datasets, parser)
    for w in wanted:
        hits = [n for n in root.iter() if isinstance(n.tag, str) and (n.text or '').strip() == w and len(n) == 0]
        if hits:
            report['found'][w] = ['/'.join(etree.QName(a).localname for a in reversed(list(h.iterancestors())) if isinstance(a.tag, str))[-80:] + '/' + etree.QName(h).localname for h in hits[:3]]
        else:
            report['notFound'].append(w)
if fields:
    report['fields'] = {k.split('.')[-1]: v for k, v in fields.items() if v and v != '/Off'}
print(json.dumps(report, ensure_ascii=False, indent=1))
