"""Holds Folio's XPS for printing to the PDF it came from: Windows' own WPF draws the XPS, Ghostscript draws the PDF,
and the two pictures are compared page by page. Neither shares code with Folio. Windows only.

Usage: python -I tools/xps_print_check.py <pydeps> <gswin64c> <file.pdf> <file.xps> <work folder> [dpi]

WPF draws no visual brushes when it draws to a picture, so tiling patterns come out blank on its side.
"""
import json, os, subprocess, sys

pydeps, gs, pdf, xps, work = sys.argv[1:6]
dpi = int(sys.argv[6]) if len(sys.argv) > 6 else 100
sys.path.insert(0, pydeps)
from PIL import Image, ImageChops

os.makedirs(work, exist_ok=True)
q = lambda x: "'" + os.path.abspath(x).replace("'", "''") + "'"
out_prefix = os.path.join(work, 'wpf-')
script = f"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName ReachFramework, PresentationCore, PresentationFramework, WindowsBase
$doc = New-Object System.Windows.Xps.Packaging.XpsDocument({q(xps)}, [System.IO.FileAccess]::Read)
try {{
  $pag = $doc.GetFixedDocumentSequence().DocumentPaginator
  $count = $pag.PageCount
  for ($i = 0; $i -lt $count; $i++) {{
    $page = $pag.GetPage($i)
    $s = {dpi} / 96.0
    $w = [int][Math]::Ceiling($page.Size.Width * $s)
    $h = [int][Math]::Ceiling($page.Size.Height * $s)
    $bitmap = New-Object System.Windows.Media.Imaging.RenderTargetBitmap($w, $h, {dpi}, {dpi}, [System.Windows.Media.PixelFormats]::Pbgra32)
    $back = New-Object System.Windows.Media.DrawingVisual
    $g = $back.RenderOpen()
    $g.DrawRectangle([System.Windows.Media.Brushes]::White, $null, (New-Object System.Windows.Rect(0, 0, $page.Size.Width, $page.Size.Height)))
    $g.Close()
    $bitmap.Render($back)
    $bitmap.Render($page.Visual)
    $encoder = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
    $encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
    $file = [System.IO.File]::Create({q(out_prefix)} + ($i + 1) + '.png')
    try {{ $encoder.Save($file) }} finally {{ $file.Close() }}
  }}
  Write-Output $count
}} finally {{ $doc.Close() }}
"""
r = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-Command', script], capture_output=True, text=True, timeout=600)
if r.returncode != 0:
    print(json.dumps({'error': 'WPF could not draw the XPS', 'detail': r.stderr[-2000:]}))
    sys.exit(1)
pages = int(r.stdout.strip().splitlines()[-1])
gs_prefix = os.path.join(work, 'gs-')
subprocess.run([gs, '-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-dUseCropBox', '-sDEVICE=png16m', f'-r{dpi}', '-dTextAlphaBits=4', '-dGraphicsAlphaBits=4', f'-sOutputFile={gs_prefix}%d.png', pdf], check=True, capture_output=True, timeout=600)
results = []
for i in range(1, pages + 1):
    a = Image.open(f'{out_prefix}{i}.png').convert('RGB')
    gpath = f'{gs_prefix}{i}.png'
    if not os.path.exists(gpath):
        results.append({'page': i, 'error': 'Ghostscript drew no such page'})
        continue
    b = Image.open(gpath).convert('RGB')
    if b.size != a.size:
        b = b.resize(a.size)
    d = ImageChops.difference(a, b).convert('L')
    hist = d.histogram()
    off = sum(hist[51:]) / max(1, sum(hist))
    # Ink anywhere on the page, so that a blank page cannot pass as a match.
    ink_a = sum(Image.eval(a.convert('L'), lambda v: 255 if v < 200 else 0).histogram()[255:])
    ink_b = sum(Image.eval(b.convert('L'), lambda v: 255 if v < 200 else 0).histogram()[255:])
    sheet = Image.new('RGB', (a.width * 3 + 20, a.height), 'gray')
    sheet.paste(a, (0, 0))
    sheet.paste(b, (a.width + 10, 0))
    sheet.paste(d.convert('RGB'), (a.width * 2 + 20, 0))
    sheet.save(os.path.join(work, f'sheet-{i}.png'))
    results.append({'page': i, 'size': a.size, 'pixelsOff': round(off * 100, 3), 'inkWpf': ink_a, 'inkGhostscript': ink_b})
print(json.dumps({'pages': pages, 'results': results}))
