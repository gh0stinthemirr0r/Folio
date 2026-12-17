"""Draws an XPS file with Windows' own reader and through Folio, and compares the pictures. Windows only.
Usage: python tools/xps_check.py <file.xps> <folio cli> <pydeps> <work folder>
Windows' reader draws no visual brushes when it draws to a picture, so those parts come out blank on its side.
"""
import os, subprocess, sys

xps, cli, pydeps, work = sys.argv[1:5]
sys.path.insert(0, pydeps)
from PIL import Image, ImageChops

os.makedirs(work, exist_ok=True)
q = lambda x: "'" + os.path.abspath(x).replace("'", "''") + "'"
theirs = os.path.join(work, 'windows.png')
script = f"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName ReachFramework, PresentationCore, PresentationFramework, WindowsBase
$doc = New-Object System.Windows.Xps.Packaging.XpsDocument({q(xps)}, [System.IO.FileAccess]::Read)
try {{
  $page = $doc.GetFixedDocumentSequence().DocumentPaginator.GetPage(0)
  $bitmap = New-Object System.Windows.Media.Imaging.RenderTargetBitmap([int]$page.Size.Width, [int]$page.Size.Height, 96, 96, [System.Windows.Media.PixelFormats]::Pbgra32)
  $back = New-Object System.Windows.Media.DrawingVisual
  $g = $back.RenderOpen()
  $g.DrawRectangle([System.Windows.Media.Brushes]::White, $null, (New-Object System.Windows.Rect(0, 0, $page.Size.Width, $page.Size.Height)))
  $g.Close()
  $bitmap.Render($back)
  $bitmap.Render($page.Visual)
  $encoder = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
  $encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
  $file = [System.IO.File]::Create({q(theirs)})
  try {{ $encoder.Save($file) }} finally {{ $file.Close() }}
}} finally {{ $doc.Close() }}
"""
subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-Command', script], check=True, capture_output=True, timeout=120)
pdf = os.path.join(work, 'folio.pdf')
mine = os.path.join(work, 'folio.png')
subprocess.run(['node', cli, 'create', 'from-file', '--file', xps, '--file-name', os.path.basename(xps), '-o', pdf], check=True, capture_output=True)
subprocess.run(['node', cli, 'export', 'png', pdf, '--dpi', '96', '-o', mine], check=True, capture_output=True)
a = Image.open(theirs).convert('RGB')
b = Image.open(mine).convert('RGB').resize(a.size)
d = ImageChops.difference(a, b)
hist = d.convert('L').histogram()
print('Pixels more than a fifth off:', round(sum(hist[48:]) / sum(hist) * 100, 2), '%')
sheet = Image.new('RGB', (a.width * 3 + 20, a.height), 'gray')
sheet.paste(a, (0, 0))
sheet.paste(b, (a.width + 10, 0))
sheet.paste(d, (a.width * 2 + 20, 0))
sheet.save(os.path.join(work, 'sheet.png'))
