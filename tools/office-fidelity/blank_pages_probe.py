"""How many pages Excel prints when cells are far apart."""
import os, sys, subprocess
sys.path.insert(0, sys.argv[2])
import openpyxl
from pdfminer.high_level import extract_pages
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
b = openpyxl.Workbook(); w = b.active; w['A1'] = 'First'; w['A400'] = 'Far down'; w['AZ1'] = 'Far right'
p = os.path.join(out, 'far.xlsx'); b.save(p)
q = lambda x: "'" + os.path.abspath(x).replace("'", "''") + "'"
script = f"""
$ErrorActionPreference = 'Stop'
$x = New-Object -ComObject Excel.Application
try {{
  $x.Visible = $false; $x.DisplayAlerts = $false; $x.AutomationSecurity = 3
  $b = $x.Workbooks.Open({q(p)}, 0, $true)
  $b.ExportAsFixedFormat(0, {q(p[:-5] + '.pdf')})
  $b.Close($false)
}} finally {{ $x.Quit() | Out-Null }}
"""
r = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, timeout=200, text=True, encoding='utf8', errors='replace')
print(r.stderr[-300:])
from pdfminer.layout import LTTextContainer
for i, page in enumerate(extract_pages(p[:-5] + '.pdf')):
    print(i, [el.get_text().strip() for el in page if isinstance(el, LTTextContainer)])
