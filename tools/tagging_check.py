"""Folio's automatic tagging, measured against the tags that real Word, Excel and PowerPoint wrote into the same PDFs.

Each PDF's own tags are read, then taken out (the tree and every marked-content operator), Folio tags the bare file, and the same reader
looks at both: pikepdf for the tag tree, and pdfminer for the words inside each marked span. Each word gets the kind of block it sits in,
by each set of tags: heading, paragraph, list item, table cell, figure, or other. The two are then compared word by word.

Usage: python tagging_check.py <folder of tagged PDFs> <cli> <pydeps> <work>
"""
import collections
import json
import os
import re
import subprocess
import sys

folder, cli, pydeps, work = sys.argv[1:5]
sys.path.insert(0, pydeps)
import pikepdf  # noqa: E402
from pdfminer.pdfdevice import PDFDevice  # noqa: E402
from pdfminer.pdfinterp import PDFPageInterpreter, PDFResourceManager  # noqa: E402
from pdfminer.pdfpage import PDFPage  # noqa: E402

os.makedirs(work, exist_ok=True)

KINDS = ['heading', 'paragraph', 'list', 'cell', 'figure', 'other']


def kind_of(role):
    if re.fullmatch(r'H\d?|Title', role):
        return 'heading'
    if role in ('P', 'Caption', 'BlockQuote', 'Quote', 'Note', 'Code', 'TOCI'):
        return 'paragraph'
    if role in ('L', 'LI', 'LBody', 'Lbl'):
        return 'list'
    if role in ('TD', 'TH', 'TR', 'Table', 'THead', 'TBody', 'TFoot'):
        return 'cell'
    if role in ('Figure', 'Formula'):
        return 'figure'
    return None  # Span, Link, Sect, Part, Div and the like say nothing about the block


class MarkedText(PDFDevice):
    """Collects the text drawn inside each marked-content span, by its MCID."""

    def __init__(self, rsrcmgr):
        super().__init__(rsrcmgr)
        self.pageno = 1
        self.stack = []
        self.text = collections.defaultdict(list)

    def begin_tag(self, tag, props=None):
        mcid = props.get('MCID') if isinstance(props, dict) else None
        self.stack.append(mcid)

    def end_tag(self):
        if self.stack:
            self.stack.pop()

    def do_tag(self, tag, props=None):
        pass

    def current(self):
        for m in reversed(self.stack):
            if m is not None:
                return m
        return None

    def render_string(self, textstate, seq, ncs, graphicstate):
        font = textstate.font
        chars = []
        for obj in seq:
            if isinstance(obj, bytes):
                for cid in font.decode(obj):
                    try:
                        chars.append(font.to_unichr(cid))
                    except Exception:
                        pass
        m = self.current()
        if m is not None:
            self.text[(self.pageno, m)].append(''.join(chars))

    def begin_page(self, page, ctm):
        pass

    def end_page(self, page):
        self.pageno += 1


def mcid_text(path):
    rm = PDFResourceManager()
    dev = MarkedText(rm)
    interp = PDFPageInterpreter(rm, dev)
    with open(path, 'rb') as f:
        for page in PDFPage.get_pages(f):
            interp.process_page(page)
    return {k: ''.join(v) for k, v in dev.text.items()}


def word_kinds(path):
    """The words of the file in the order its tags give them, each with the kind of block it sits in."""
    texts = mcid_text(path)
    out = []
    with pikepdf.open(path) as pdf:
        pages = {p.objgen: i + 1 for i, p in enumerate(pdf.pages)}
        root = pdf.Root.get('/StructTreeRoot')
        if root is None:
            return out
        rolemap = {str(k): str(v) for k, v in root.get('/RoleMap', {}).items()} if '/RoleMap' in root else {}

        def role_of(el):
            s = str(el.get('/S', ''))[1:]
            seen = 0
            while ('/' + s) in rolemap and seen < 8:
                s = rolemap['/' + s][1:]
                seen += 1
            return s

        def walk(el, kind, page, depth):
            if depth > 200:
                return
            if isinstance(el, int) or (isinstance(el, pikepdf.Object) and el._type_code == pikepdf.ObjectType.integer):
                if page:
                    for w in texts.get((page, int(el)), '').split():
                        out.append((w, kind or 'other'))
                return
            if not isinstance(el, pikepdf.Dictionary):
                if isinstance(el, pikepdf.Array):
                    for k in el:
                        walk(k, kind, page, depth + 1)
                return
            t = el.get('/Type')
            if t == pikepdf.Name.MCR:
                pg = pages.get(el.Pg.objgen) if '/Pg' in el else page
                walk(int(el.MCID), kind, pg, depth + 1)
                return
            if t == pikepdf.Name.OBJR:
                return
            here = kind
            if '/S' in el:
                k = kind_of(role_of(el))
                if k:
                    here = k
            pg = pages.get(el.Pg.objgen) if '/Pg' in el and el.Pg.objgen in pages else page
            if '/K' in el:
                walk(el.K, here, pg, depth + 1)

        walk(root.get('/K'), None, None, 0)
    return out


def strip(src, dst):
    """Takes the tags out: the tree, the marks in every page's content, and what points to them."""
    with pikepdf.open(src) as pdf:
        for key in ('/StructTreeRoot', '/MarkInfo'):
            if key in pdf.Root:
                del pdf.Root[key]
        for page in pdf.pages:
            if '/StructParents' in page:
                del page['/StructParents']
            ops = [op for op in pikepdf.parse_content_stream(page) if str(op.operator) not in ('BDC', 'BMC', 'EMC', 'MP', 'DP')]
            page.Contents = pdf.make_stream(pikepdf.unparse_content_stream(ops))
            for a in page.get('/Annots', []):
                if '/StructParent' in a:
                    del a['/StructParent']
        pdf.save(dst)


def align(a, b):
    """Words of the two in step, by matching the same words in order; words one side lacks are left out of the counts."""
    import difflib
    sm = difflib.SequenceMatcher(a=[w for w, _ in a], b=[w for w, _ in b], autojunk=False)
    pairs = []
    for block in sm.get_matching_blocks():
        for i in range(block.size):
            pairs.append((a[block.a + i][1], b[block.b + i][1]))
    return pairs


results = {}
confusion = collections.Counter()
for name in sorted(os.listdir(folder)):
    if not name.lower().endswith('.pdf'):
        continue
    src = os.path.join(folder, name)
    bare = os.path.join(work, name.replace('.pdf', '-bare.pdf'))
    mine = os.path.join(work, name.replace('.pdf', '-folio.pdf'))
    strip(src, bare)
    r = subprocess.run(['node', cli, 'a11y', 'autotag', bare, '-o', mine, '--json'], capture_output=True, text=True, timeout=600)
    if r.returncode:
        results[name] = {'error': r.stderr[:300]}
        continue
    truth = word_kinds(src)
    found = word_kinds(mine)
    pairs = align(truth, found)
    same = sum(1 for t, f in pairs if t == f)
    for t, f in pairs:
        confusion[(t, f)] += 1
    results[name] = {'words': len(truth), 'matched': len(pairs), 'agree': round(same / len(pairs), 3) if pairs else None}
    print(f"{name}: {len(truth)} words tagged by Office, {len(pairs)} found in both, {results[name]['agree']} in the same kind of block", flush=True)

total = sum(confusion.values())
agree = sum(v for (t, f), v in confusion.items() if t == f)
by_kind = {}
for k in KINDS:
    truth_k = sum(v for (t, f), v in confusion.items() if t == k)
    found_k = sum(v for (t, f), v in confusion.items() if f == k)
    both = confusion[(k, k)]
    by_kind[k] = {'office': truth_k, 'folio': found_k, 'recall': round(both / truth_k, 3) if truth_k else None, 'precision': round(both / found_k, 3) if found_k else None}
summary = {'files': len(results), 'words': total, 'agree': round(agree / total, 3) if total else None, 'byKind': by_kind, 'confusion': {f'{t}->{f}': v for (t, f), v in sorted(confusion.items(), key=lambda x: -x[1])}, 'perFile': results}
with open(os.path.join(work, 'tagging.json'), 'w') as f:
    json.dump(summary, f, indent=1)
print(json.dumps({k: summary[k] for k in ('files', 'words', 'agree', 'byKind')}, indent=1))
