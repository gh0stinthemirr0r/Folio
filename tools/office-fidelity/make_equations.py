"""Word files full of equations, written by hand, exported to PDF by real Word for comparison."""
import os, sys, zipfile, subprocess

out = sys.argv[1]
os.makedirs(out, exist_ok=True)

def r(t, **kw):
    sty = kw.get('sty')
    pr = ''
    if sty: pr += f'<m:sty m:val="{sty}"/>'
    if kw.get('nor'): pr += '<m:nor/>'
    if kw.get('scr'): pr += f'<m:scr m:val="{kw["scr"]}"/>'
    t = t.replace('&', '&amp;').replace('<', '&lt;')
    return f'<m:r>{"<m:rPr>" + pr + "</m:rPr>" if pr else ""}<w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/></w:rPr><m:t xml:space="preserve">{t}</m:t></m:r>'
def e(*c): return '<m:e>' + ''.join(c) + '</m:e>'
def frac(n, d, kind=None):
    pr = f'<m:fPr><m:type m:val="{kind}"/></m:fPr>' if kind else ''
    return f'<m:f>{pr}<m:num>{n}</m:num><m:den>{d}</m:den></m:f>'
def sup(b, s): return f'<m:sSup><m:e>{b}</m:e><m:sup>{s}</m:sup></m:sSup>'
def sub(b, s): return f'<m:sSub><m:e>{b}</m:e><m:sub>{s}</m:sub></m:sSub>'
def subsup(b, a, c): return f'<m:sSubSup><m:e>{b}</m:e><m:sub>{a}</m:sub><m:sup>{c}</m:sup></m:sSubSup>'
def rad(x, deg=None):
    if deg is None: return f'<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>{x}</m:e></m:rad>'
    return f'<m:rad><m:deg>{deg}</m:deg><m:e>{x}</m:e></m:rad>'
def nary(chr_, a, b, x, loc='undOvr', hide=''):
    return f'<m:nary><m:naryPr><m:chr m:val="{chr_}"/><m:limLoc m:val="{loc}"/>{hide}</m:naryPr><m:sub>{a}</m:sub><m:sup>{b}</m:sup><m:e>{x}</m:e></m:nary>'
def d(*parts, beg=None, end=None, sep=None):
    pr = ''
    if beg is not None: pr += f'<m:begChr m:val="{beg}"/>'
    if sep is not None: pr += f'<m:sepChr m:val="{sep}"/>'
    if end is not None: pr += f'<m:endChr m:val="{end}"/>'
    return f'<m:d><m:dPr>{pr}</m:dPr>' + ''.join(e(p) for p in parts) + '</m:d>'
def func(name, x): return f'<m:func><m:fName>{r(name, sty="p")}</m:fName><m:e>{x}</m:e></m:func>'
def acc(x, c=None):
    pr = f'<m:accPr><m:chr m:val="{c}"/></m:accPr>' if c else ''
    return f'<m:acc>{pr}<m:e>{x}</m:e></m:acc>'
def bar(x, pos='top'): return f'<m:bar><m:barPr><m:pos m:val="{pos}"/></m:barPr><m:e>{x}</m:e></m:bar>'
def lim(x, l, upper=False):
    tag = 'limUpp' if upper else 'limLow'
    return f'<m:{tag}><m:e>{x}</m:e><m:lim>{l}</m:lim></m:{tag}>'
def group(x, c='⏟', pos='bot'): return f'<m:groupChr><m:groupChrPr><m:chr m:val="{c}"/><m:pos m:val="{pos}"/></m:groupChrPr><m:e>{x}</m:e></m:groupChr>'
def box(x): return f'<m:borderBox><m:e>{x}</m:e></m:borderBox>'
def matrix(rows): return '<m:m>' + ''.join('<m:mr>' + ''.join(e(c) for c in row) + '</m:mr>' for row in rows) + '</m:m>'
def eqarr(rows): return '<m:eqArr>' + ''.join(e(c) for c in rows) + '</m:eqArr>'
def omath(*c): return '<m:oMath>' + ''.join(c) + '</m:oMath>'
def para(*c): return '<w:p><m:oMathPara>' + omath(*c) + '</m:oMathPara></w:p>'
def text(*parts):
    body = ''
    for p in parts:
        if p.startswith('<'): body += p
        else: body += f'<w:r><w:t xml:space="preserve">{p}</w:t></w:r>'
    return f'<w:p>{body}</w:p>'

x, y, a, b, c, n, i, k = [r(v) for v in 'xyabcnik']

quadratic = para(x, r('='), frac(r('-') + b + r('±') + rad(sup(b, r('2')) + r('-') + r('4') + a + c), r('2') + a))
pythag = para(sup(a, r('2')) + r('+') + sup(b, r('2')) + r('=') + sup(c, r('2')))
summ = para(nary('∑', i + r('=1'), n, sup(i, r('2'))), r('='), frac(n + d(n + r('+1')) + d(r('2') + n + r('+1')), r('6')))
integral = para(nary('∫', r('0'), r('∞'), sup(r('e'), r('-') + sup(x, r('2'))) + r('d') + x, loc='subSup'), r('='), frac(rad(r('π')), r('2')))
product = para(nary('∏', k + r('=1'), n, frac(k, k + r('+1'))), r('='), frac(r('1'), n + r('+1')))
contour = para(nary('∮', r('C'), '', r('f') + d(r('z')) + r('d') + r('z'), loc='subSup', hide='<m:supHide m:val="1"/>'), r('=2πi'))
matrix1 = para(r('A'), r('='), d(matrix([[a, b, c], [r('d'), r('e'), r('f')], [r('1'), r('0'), r('0')]]), beg='[', end=']'))
matrix2 = para(d(matrix([[frac(r('1'), r('2')), r('0')], [r('0'), sup(x, r('2'))]])), d(x, y, sep=','), r('='), d(matrix([[r('1')], [r('2')]]), beg='|', end='|'))
cases = para(r('f') + d(x), r('='), d(eqarr([sup(x, r('2')) + r(',  ') + x + r('≥0'), r('-') + x + r(',  ') + x + r('<0')]), beg='{', end=''))
aligned = para(eqarr([r('2') + x + r('&=') + r('4'), x + r('&=') + r('2'), y + r('&=') + x + r('+1')]))
nested = para(frac(r('1'), r('1+') + frac(r('1'), r('1+') + frac(r('1'), r('1+') + frac(r('1'), x)))))
trig = para(func('sin', sup(r('θ'), r('2'))), r('+'), func('cos', r('θ')), r('='), func('log', d(x + r('+1'))), r('+'), func('tan', x))
limits = para(lim(r('lim', sty='p'), n + r('→∞')), d(r('1+') + frac(r('1'), n)), r('=e'))
accents = para(acc(x), r(' '), acc(y, '̃'), r(' '), acc(a, '⃗'), r(' '), acc(b, '̇'), r(' '), acc(c, '̈'), r(' '), bar(x + r('+') + y), r(' '), bar(a + b, 'bot'), r(' '), acc(r('abc'), '̂'))
groups = para(group(a + r('+') + b + r('+') + c), r('='), group(x + r('+') + y, '⏞', 'top'), r(' '), box(x + r('=2')))
scripts = para(subsup(x, i, r('2')), r('+'), sub(y, i + r(',') + r('j')), r('+'), sup(r('e'), sup(x, r('2'))), r('+'), f'<m:sPre><m:sub>{r("1")}</m:sub><m:sup>{r("2")}</m:sup><m:e>{r("X")}</m:e></m:sPre>')
roots = para(rad(x + r('+') + y, r('3')), r('+'), rad(frac(a, b)), r('+'), rad(rad(x)), r('+'), rad(r('2'), n))
delims = para(d(frac(a, b)), d(frac(a, b), beg='[', end=']'), d(frac(a, b), beg='{', end='}'), d(frac(a, b), beg='⟨', end='⟩'), d(frac(a, b), beg='|', end='|'), d(frac(a, b), beg='‖', end='‖'), d(frac(a, b), beg='⌊', end='⌋'), d(frac(a, b), beg='⌈', end='⌉'))
tall = para(d(frac(frac(a, b), frac(c, n)) + r('+') + nary('∑', i + r('=0'), n, frac(frac(a, b), frac(c, x)))))
fonts = para(r('A', sty='b'), r('+'), r('B', sty='bi'), r('+'), r('C', sty='p'), r('+'), r('R', scr='double-struck'), r('+'), r('L', scr='script'), r('+'), r('G', scr='fraktur'), r('+'), r('text', nor=True), r('+'), r('Z', scr='sans-serif'))
kinds = para(frac(a, b, 'skw'), r(' '), frac(a, b, 'lin'), r(' '), frac(a, b, 'noBar'), r(' '), d(frac(n, k, 'noBar')))
inline = text('Running text with ', omath(sup(x, r('2'))), ' and a fraction ', omath(frac(a, b)), ' and a sum ', omath(nary('∑', i + r('=1'), n, x, loc='subSup')), ' in the middle of the line, and then ', omath(rad(x + r('+1'))), ' with more words after it so the line wraps around and shows how spacing comes out on the next line of text ', omath(sub(x, i), r('='), func('sin', y)), ' at the end.')
long = para(*[f for v in range(1, 15) for f in (r(f'x{v}'), r('+'))], r('y'))
left = '<w:p><m:oMathPara><m:oMathParaPr><m:jc m:val="left"/></m:oMathParaPr>' + omath(x, r('=1')) + '</m:oMathPara></w:p>'
right = '<w:p><m:oMathPara><m:oMathParaPr><m:jc m:val="right"/></m:oMathParaPr>' + omath(x, r('=2')) + '</m:oMathPara></w:p>'
big_size = '<w:p><m:oMathPara><m:oMath><m:r><w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/><w:color w:val="C00000"/><w:sz w:val="40"/></w:rPr><m:t>x+y</m:t></m:r></m:oMath></m:oMathPara></w:p>'


def sized(sz):
    rp = f'<w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/><w:sz w:val="{sz}"/></w:rPr>'
    run = lambda t: f'<m:r>{rp}<m:t>{t}</m:t></m:r>'
    return f'<w:p><w:pPr><w:rPr><w:sz w:val="{sz}"/></w:rPr></w:pPr><m:oMathPara><m:oMath><m:sSup><m:e>{run("A")}</m:e><m:sup><m:sSup><m:e>{run("B")}</m:e><m:sup>{run("C")}</m:sup></m:sSup></m:sup></m:sSup></m:oMath></m:oMathPara></w:p>'
DOCS = {
    'math-sizes': [sized(v) for v in (16, 18, 20, 21, 22, 24, 26, 28, 32, 36, 40, 48, 56, 72)],
    'math-basic': [text('Basic equations.'), quadratic, pythag, summ, integral, product, contour, inline],
    'math-grids': [text('Grids.'), matrix1, matrix2, cases, aligned, nested],
    'math-marks': [text('Marks.'), trig, limits, accents, groups, scripts, roots],
    'math-tall': [text('Tall brackets.'), delims, tall, fonts, kinds, long, left, right, big_size],
}

HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>'
TAIL = '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="720" w:right="1080" w:bottom="720" w:left="1080" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr></w:body></w:document>'
STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="24"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160"/></w:pPr></w:pPrDefault></w:docDefaults></w:styles>'
docs = []
for name, body in DOCS.items():
    path = os.path.join(out, name + '.docx')
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>')
        z.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr('word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')
        z.writestr('word/styles.xml', STYLES)
        z.writestr('word/document.xml', HEAD + ''.join(body) + TAIL)
    docs.append(path)

q = lambda p: "'" + os.path.abspath(p).replace("'", "''") + "'"
NL = chr(10)
lines = [f"$d = $w.Documents.Open({q(p)}, $false, $true, $false); $d.ExportAsFixedFormat({q(p[:-5] + '.word.pdf')}, 17); $d.Close(0)" for p in docs]
script = "$ErrorActionPreference = 'Stop'" + NL + "$w = New-Object -ComObject Word.Application" + NL + "try {" + NL + "  $w.Visible = $false; $w.DisplayAlerts = 0; $w.AutomationSecurity = 3" + NL + "  " + (NL + "  ").join(lines) + NL + "} finally { $w.Quit() | Out-Null }"
res = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, text=True, timeout=500, encoding='utf8', errors='replace')
print(res.stdout[-500:], res.stderr[-800:])
print(len(docs), 'documents')
