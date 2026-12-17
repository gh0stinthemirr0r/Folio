"""How Word places what follows a page break, by compatibility mode."""
import os, sys, zipfile, subprocess
out = sys.argv[1]
sys.path.insert(0, sys.argv[2])
os.makedirs(out, exist_ok=True)
NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
def doc(body, settings):
    return f'<?xml version="1.0"?><w:document {NS}><w:body>{body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>'
TEXT = '<w:p><w:r><w:t>First page text</w:t></w:r></w:p>'
TARGET = '<w:p><w:pPr><w:spacing w:before="480" w:after="0"/></w:pPr><w:r><w:t>Target here</w:t></w:r></w:p>'
CASES = {
    'alone': TEXT + '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' + TARGET,
    'after-text': '<w:p><w:r><w:t>First page text</w:t></w:r><w:r><w:br w:type="page"/></w:r></w:p>' + TARGET,
    'mid-para': '<w:p><w:r><w:t>First page text</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>Target here</w:t></w:r></w:p>',
    'before-prop': TEXT + '<w:p><w:pPr><w:pageBreakBefore/><w:spacing w:before="480" w:after="0"/></w:pPr><w:r><w:t>Target here</w:t></w:r></w:p>',
    'section': '<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:pPr><w:r><w:t>First page text</w:t></w:r></w:p>' + TARGET,
}
MODES = {'none': None, '11': 11, '12': 12, '14': 14, '15': 15, 'split': 'split'}
files = []
for mode, value in MODES.items():
    for name, body in CASES.items():
        p = os.path.join(out, f'{mode}-{name}.docx')
        with zipfile.ZipFile(p, 'w', zipfile.ZIP_DEFLATED) as z:
            z.writestr('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/></Types>')
            z.writestr('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
            z.writestr('word/_rels/document.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/></Relationships>')
            compat = '' if value is None else '<w:compat><w:splitPgBreakAndParaMark/></w:compat>' if value == 'split' else f'<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="{value}"/></w:compat>'
            z.writestr('word/settings.xml', f'<?xml version="1.0"?><w:settings {NS}>{compat}</w:settings>')
            z.writestr('word/document.xml', doc(body, None))
        files.append(p)
q = lambda x: "'" + os.path.abspath(x).replace("'", "''") + "'"
NL = chr(10)
lines = [f"$d = $w.Documents.Open({q(p)}, $false, $true, $false); $d.ExportAsFixedFormat({q(p[:-5] + '.pdf')}, 17); $d.Close(0)" for p in files]
script = "$ErrorActionPreference = 'Stop'" + NL + "$w = New-Object -ComObject Word.Application" + NL + "try {" + NL + "  $w.Visible = $false; $w.DisplayAlerts = 0; $w.AutomationSecurity = 3" + NL + "  " + (NL + "  ").join(lines) + NL + "} finally { $w.Quit() | Out-Null }"
r = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, text=True, timeout=500, encoding='utf8', errors='replace')
print(r.stderr[-500:])
from pdfminer.high_level import extract_pages
from pdfminer.layout import LTTextContainer
for p in files:
    pdf = p[:-5] + '.pdf'
    res = []
    for i, page in enumerate(extract_pages(pdf)):
        for el in page:
            if isinstance(el, LTTextContainer) and 'Target' in el.get_text():
                res.append((i, round(el.y1, 1)))
    print(os.path.basename(p)[:-5], res)
