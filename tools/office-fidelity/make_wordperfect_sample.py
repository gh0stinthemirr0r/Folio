"""Makes a Word document with what a WordPerfect export must carry: a header, page numbers in the footer, headings,
bold, italic and underlined words, footnotes, a table, a centered and a justified paragraph, and a second page; then
saves it as PDF through Word itself, for tools/wpd_check.py to compare Folio's WordPerfect file with.

Usage: python -I tools/office-fidelity/make_wordperfect_sample.py <out folder>
"""
import os
import subprocess
import sys

SCRIPT = r'''
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force $Out | Out-Null
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
  $doc = $word.Documents.Add()
  $doc.PageSetup.TopMargin = 72; $doc.PageSetup.BottomMargin = 72; $doc.PageSetup.LeftMargin = 90; $doc.PageSetup.RightMargin = 72
  $section = $doc.Sections.Item(1)
  $section.Headers.Item(1).Range.Text = 'Northside Studio - Project 2026-001'
  $section.Footers.Item(1).PageNumbers.Add(1, $true) | Out-Null
  $sel = $word.Selection
  $sel.Style = $doc.Styles.Item(-2)  # Heading 1
  $sel.TypeText('Workshop printing')
  $sel.TypeParagraph()
  $sel.Style = $doc.Styles.Item(-1)  # Normal
  $sel.ParagraphFormat.Alignment = 3  # justified
  $sel.TypeText('Our team met at the studio on the third of March to review the poster design for a ')
  $sel.Font.Bold = 1; $sel.TypeText('weekend workshop'); $sel.Font.Bold = 0
  $sel.TypeText('. The designer brought the ')
  $sel.Font.Italic = 1; $sel.TypeText('original sketches'); $sel.Font.Italic = 0
  $sel.TypeText(', which we scanned the same day. The team checked the paper samples and selected a matte finish. The print order was ')
  $sel.Font.Underline = 1; $sel.TypeText('paid in full'); $sel.Font.Underline = 0
  $sel.TypeText(' before the posters arrived at the studio on Friday afternoon.')
  $sel.TypeParagraph()
  $sel.ParagraphFormat.Alignment = 1  # centered
  $sel.TypeText('Fees and costs')
  $sel.TypeParagraph()
  $sel.ParagraphFormat.Alignment = 0
  $table = $doc.Tables.Add($sel.Range, 3, 3)
  $table.Borders.Enable = 1
  $cells = @(('Service', 'Hours', 'Amount'), ('Poster design', '2', '150.00'), ('Copies', '0', '12.50'))
  for ($r = 0; $r -lt 3; $r++) { for ($c = 0; $c -lt 3; $c++) { $table.Cell($r + 1, $c + 1).Range.Text = $cells[$r][$c] } }
  $sel.EndKey(6) | Out-Null
  $sel.TypeParagraph()
  $sel.TypeText('The total of 162.50 dollars appears on the March studio expense report.')
  $sel.InsertBreak(7)
  $sel.Style = $doc.Styles.Item(-3)  # Heading 2
  $sel.TypeText('Second page')
  $sel.TypeParagraph()
  $sel.Style = $doc.Styles.Item(-1)
  $sel.TypeText('This page shows that a hard page break and the running header and footer carry over to the next page.')
  # The notes, each at the end of the words it belongs to.
  foreach ($pair in @(@('the same day', 'Scans are stored in the project folder.'), @('a matte finish', 'Use the same finish for the workshop handouts.'))) {
    $r = $doc.Content
    if ($r.Find.Execute($pair[0])) {
      $r.Collapse(0)
      $doc.Footnotes.Add($r, [Type]::Missing, $pair[1]) | Out-Null
    }
  }
  $docx = Join-Path $Out 'wordperfect-sample.docx'
  $pdf = Join-Path $Out 'wordperfect-sample.pdf'
  $doc.SaveAs2([string]$docx, 16)
  $doc.ExportAsFixedFormat([string]$pdf, 17)
  $doc.Close(0)
} finally {
  $word.Quit()
}
'''

out = os.path.abspath(sys.argv[1])
os.makedirs(out, exist_ok=True)
script = "$Out = '" + out.replace("'", "''") + "'\n" + SCRIPT
r = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], capture_output=True, text=True, timeout=300)
if r.returncode:
    print(r.stderr[-1500:])
sys.exit(r.returncode)
