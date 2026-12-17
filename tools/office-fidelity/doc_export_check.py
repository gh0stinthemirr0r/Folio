"""Opens Word 97-2003 files Folio wrote in real Word, and reports what Word found: paragraphs, styles, tables and pictures.
Only files Folio made go through this. It needs Word on the machine, and saves each as PDF beside it, as Word sees it.
Usage: python tools/office-fidelity/doc_export_check.py <file.doc> [more.doc ...]
"""
import os, subprocess, sys

SCRIPT = r'''
$ErrorActionPreference='Stop'
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
  foreach ($path in $env:FOLIO_DOC_FILES -split ';') {
    $doc = $word.Documents.Open($path, $false, $true, $false)
    try {
      $styles = @{}
      foreach ($p in $doc.Paragraphs) { $n = [string]$p.Style.NameLocal; $styles[$n] = 1 + [int]$styles[$n] }
      Write-Output ("{0}: paragraphs {1} tables {2} pictures {3} pages {4}" -f $path, $doc.Paragraphs.Count, $doc.Tables.Count, $doc.InlineShapes.Count, $doc.ComputeStatistics(2))
      Write-Output ("  styles: " + (($styles.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ', '))
      if ($doc.Tables.Count -gt 0) { $t = $doc.Tables.Item(1); Write-Output ("  table 1: " + $t.Rows.Count + " rows " + $t.Columns.Count + " cols") }
      if ($doc.InlineShapes.Count -gt 0) { $s = $doc.InlineShapes.Item(1); Write-Output ("  picture 1: " + $s.Width + " x " + $s.Height) }
      $out = [System.IO.Path]::ChangeExtension($path, '.word.pdf')
      $doc.SaveAs([ref]$out, [ref]17)
    } finally {
      $doc.Close(0)
    }
  }
} finally {
  $word.Quit()
}
'''

files = [os.path.abspath(f) for f in sys.argv[1:]]
env = {**os.environ, 'FOLIO_DOC_FILES': ';'.join(files)}
sys.exit(subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', SCRIPT], env=env).returncode)
