"""Opens files in the real Microsoft Office, to see whether it accepts what Folio writes.

Usage: office_open.py <file.docx|.dotx|.xlsx|.xltx|.pptx|.potx>... [--pdf <folder>]

Runs Office by automation in a hidden window of its own, with macros off and files read-only. Only use it
on files you made or trust. With --pdf, Office also saves each as a PDF, for comparing layouts. Prints one
JSON object for each file. Skips PowerPoint if it is already running, since PowerPoint shares one instance.
"""
import json
import os
import subprocess
import sys


def powershell(script: str, timeout: int) -> str:
    r = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, timeout=timeout, text=True, encoding="utf8", errors="replace")
    if r.returncode != 0 and not r.stdout.strip():
        raise RuntimeError(r.stderr.strip()[:800])
    return r.stdout.strip()


def quote(path: str) -> str:
    return "'" + path.replace("'", "''") + "'"


WORD = """
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$w = New-Object -ComObject Word.Application
try {
  $w.Visible = $false; $w.DisplayAlerts = 0; $w.AutomationSecurity = 3
  $d = $w.Documents.Open(%(path)s, $false, $true, $false)
  $o = @{ pages = $d.ComputeStatistics(2); words = $d.ComputeStatistics(0); paragraphs = $d.Paragraphs.Count; tables = $d.Tables.Count; images = $d.InlineShapes.Count; comments = $d.Comments.Count; text = $d.Content.Text.Substring(0, [Math]::Min(4000, $d.Content.Text.Length)) }
  if (%(pdf)s) { $d.ExportAsFixedFormat(%(pdf)s, 17) }
  $d.Close(0)
  $o | ConvertTo-Json -Compress
} finally { $w.Quit() | Out-Null }
"""

EXCEL = """
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$x = New-Object -ComObject Excel.Application
try {
  $x.Visible = $false; $x.DisplayAlerts = $false; $x.AutomationSecurity = 3
  $b = $x.Workbooks.Open(%(path)s, 0, $true)
  $sheets = @(); foreach ($s in $b.Worksheets) { $sheets += @{ name = $s.Name; rows = $s.UsedRange.Rows.Count; columns = $s.UsedRange.Columns.Count; first = [string]$s.UsedRange.Cells.Item(1, 1).Text } }
  $o = @{ sheets = $sheets; count = $b.Worksheets.Count }
  if (%(pdf)s) { $b.ExportAsFixedFormat(0, %(pdf)s) }
  $b.Close($false)
  $o | ConvertTo-Json -Compress -Depth 4
} finally { $x.Quit() | Out-Null }
"""

POWERPOINT = """
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$p = New-Object -ComObject PowerPoint.Application
try {
  $p.AutomationSecurity = 3
  $f = $p.Presentations.Open(%(path)s, -1, 0, 0)
  $shapes = 0; $text = ''
  foreach ($s in $f.Slides) { $shapes += $s.Shapes.Count; foreach ($h in $s.Shapes) { if ($h.HasTextFrame) { $text += $h.TextFrame.TextRange.Text + ' ' } } }
  $o = @{ slides = $f.Slides.Count; shapes = $shapes; text = $text.Substring(0, [Math]::Min(4000, $text.Length)) }
  if (%(pdf)s) { $f.SaveAs(%(pdf)s, 32) }
  $f.Close()
  $o | ConvertTo-Json -Compress
} finally { $p.Quit() | Out-Null }
"""


def main() -> int:
    sys.stdout.reconfigure(encoding="utf8", errors="replace")
    args = sys.argv[1:]
    pdf_dir = None
    if "--pdf" in args:
        i = args.index("--pdf")
        pdf_dir = os.path.abspath(args[i + 1])
        del args[i : i + 2]
        os.makedirs(pdf_dir, exist_ok=True)
    running = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "Get-Process POWERPNT -ErrorAction SilentlyContinue | Measure-Object | Select-Object -ExpandProperty Count"], capture_output=True, text=True).stdout.strip()
    bad = 0
    for path in args:
        full = os.path.abspath(path)
        ext = os.path.splitext(full)[1].lower()
        target = "$null"
        if pdf_dir:
            target = quote(os.path.join(pdf_dir, os.path.splitext(os.path.basename(full))[0] + ".pdf"))
        script = WORD if ext in (".docx", ".doc", ".rtf", ".dotx") else EXCEL if ext in (".xlsx", ".xls", ".xltx") else POWERPOINT
        if script is POWERPOINT and running not in ("", "0"):
            print(json.dumps({"file": os.path.basename(full), "skipped": "PowerPoint is already running"}))
            continue
        try:
            out = json.loads(powershell(script % {"path": quote(full), "pdf": target}, 180))
            out["file"] = os.path.basename(full)
            out["opened"] = True
        except Exception as e:
            out = {"file": os.path.basename(full), "opened": False, "error": str(e)[:400]}
            bad += 1
        print(json.dumps(out))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
