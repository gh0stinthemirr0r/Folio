# Makes metafiles with Windows' own GDI and GDI+, and draws each with GDI+ as the picture to compare against.
param([string]$Out)
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Runtime.InteropServices;
public static class G {
  [DllImport("gdi32")] public static extern IntPtr CreateEnhMetaFileW(IntPtr hdc, [MarshalAs(UnmanagedType.LPWStr)] string file, ref RECT frame, [MarshalAs(UnmanagedType.LPWStr)] string desc);
  [DllImport("gdi32")] public static extern IntPtr CloseEnhMetaFile(IntPtr hdc);
  [DllImport("gdi32")] public static extern bool DeleteEnhMetaFile(IntPtr h);
  [DllImport("gdi32")] public static extern IntPtr CreateMetaFileW([MarshalAs(UnmanagedType.LPWStr)] string file);
  [DllImport("gdi32")] public static extern IntPtr CloseMetaFile(IntPtr hdc);
  [DllImport("gdi32")] public static extern bool DeleteMetaFile(IntPtr h);
  [DllImport("gdi32")] public static extern int SetMapMode(IntPtr hdc, int m);
  [DllImport("gdi32")] public static extern bool SetWindowExtEx(IntPtr hdc, int x, int y, IntPtr p);
  [DllImport("gdi32")] public static extern bool SetWindowOrgEx(IntPtr hdc, int x, int y, IntPtr p);
  [DllImport("gdi32")] public static extern bool SetViewportExtEx(IntPtr hdc, int x, int y, IntPtr p);
  [DllImport("gdi32")] public static extern bool SetViewportOrgEx(IntPtr hdc, int x, int y, IntPtr p);
  [DllImport("gdi32")] public static extern IntPtr CreateSolidBrush(uint c);
  [DllImport("gdi32")] public static extern IntPtr CreateHatchBrush(int s, uint c);
  [DllImport("gdi32")] public static extern IntPtr CreatePen(int s, int w, uint c);
  [DllImport("gdi32")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr o);
  [DllImport("gdi32")] public static extern bool DeleteObject(IntPtr o);
  [DllImport("gdi32")] public static extern IntPtr GetStockObject(int i);
  [DllImport("gdi32")] public static extern bool Rectangle(IntPtr hdc, int l, int t, int r, int b);
  [DllImport("gdi32")] public static extern bool Ellipse(IntPtr hdc, int l, int t, int r, int b);
  [DllImport("gdi32")] public static extern bool RoundRect(IntPtr hdc, int l, int t, int r, int b, int w, int h);
  [DllImport("gdi32")] public static extern bool Pie(IntPtr hdc, int l, int t, int r, int b, int xs, int ys, int xe, int ye);
  [DllImport("gdi32")] public static extern bool Arc(IntPtr hdc, int l, int t, int r, int b, int xs, int ys, int xe, int ye);
  [DllImport("gdi32")] public static extern bool Chord(IntPtr hdc, int l, int t, int r, int b, int xs, int ys, int xe, int ye);
  [DllImport("gdi32")] public static extern bool MoveToEx(IntPtr hdc, int x, int y, IntPtr p);
  [DllImport("gdi32")] public static extern bool LineTo(IntPtr hdc, int x, int y);
  [DllImport("gdi32")] public static extern bool Polygon(IntPtr hdc, POINT[] p, int n);
  [DllImport("gdi32")] public static extern bool PolyBezier(IntPtr hdc, POINT[] p, uint n);
  [DllImport("gdi32", CharSet = CharSet.Unicode)] public static extern bool TextOutW(IntPtr hdc, int x, int y, string s, int n);
  [DllImport("gdi32")] public static extern uint SetTextColor(IntPtr hdc, uint c);
  [DllImport("gdi32")] public static extern int SetBkMode(IntPtr hdc, int m);
  [DllImport("gdi32")] public static extern uint SetBkColor(IntPtr hdc, uint c);
  [DllImport("gdi32")] public static extern uint SetTextAlign(IntPtr hdc, uint a);
  [DllImport("gdi32", CharSet = CharSet.Unicode)] public static extern IntPtr CreateFontW(int h, int w, int esc, int ori, int weight, uint it, uint un, uint st, uint cs, uint op, uint cp, uint q, uint pf, string face);
  [DllImport("gdi32")] public static extern int SaveDC(IntPtr hdc);
  [DllImport("gdi32")] public static extern bool RestoreDC(IntPtr hdc, int n);
  [DllImport("gdi32")] public static extern int IntersectClipRect(IntPtr hdc, int l, int t, int r, int b);
  [DllImport("gdi32")] public static extern int ExcludeClipRect(IntPtr hdc, int l, int t, int r, int b);
  [DllImport("gdi32")] public static extern bool BeginPath(IntPtr hdc);
  [DllImport("gdi32")] public static extern bool EndPath(IntPtr hdc);
  [DllImport("gdi32")] public static extern bool StrokeAndFillPath(IntPtr hdc);
  [DllImport("gdi32")] public static extern bool SelectClipPath(IntPtr hdc, int mode);
  [DllImport("gdi32")] public static extern bool SetWorldTransform(IntPtr hdc, ref XFORM x);
  [DllImport("gdi32")] public static extern int SetGraphicsMode(IntPtr hdc, int m);
  [DllImport("gdi32")] public static extern int SetPolyFillMode(IntPtr hdc, int m);
  [DllImport("gdi32")] public static extern bool StretchDIBits2(IntPtr h);
  [DllImport("user32")] public static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32")] public static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("msimg32")] public static extern bool GradientFill(IntPtr hdc, TRIVERTEX[] v, uint nv, GRADIENT_RECT[] m, uint nm, uint mode);
  [DllImport("gdi32")] public static extern int StretchDIBits(IntPtr hdc, int xd, int yd, int wd, int hd, int xs, int ys, int ws, int hs, byte[] bits, ref BITMAPINFO bmi, uint usage, uint rop);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int l, t, r, b; public RECT(int a, int b2, int c, int d) { l = a; t = b2; r = c; b = d; } }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x, y; public POINT(int a, int b) { x = a; y = b; } }
  [StructLayout(LayoutKind.Sequential)] public struct XFORM { public float a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] public struct TRIVERTEX { public int x, y; public ushort r, g, b, a; }
  [StructLayout(LayoutKind.Sequential)] public struct GRADIENT_RECT { public uint ul, lr; }
  [StructLayout(LayoutKind.Sequential)] public struct BITMAPINFO { public uint size; public int w, h; public ushort planes, bits; public uint comp, sizeImage; public int xp, yp; public uint used, important; }

  public static IntPtr EmfOpen(string file, int wmm100, int hmm100) {
    RECT f = new RECT(0, 0, wmm100, hmm100);
    return CreateEnhMetaFileW(IntPtr.Zero, file, ref f, "Folio test\0\0");
  }
  public static uint C(int r, int g, int b) { return (uint)(r | g << 8 | b << 16); }

  public static void Shapes(IntPtr dc) {
    IntPtr red = CreateSolidBrush(C(220, 40, 40)); IntPtr green = CreateSolidBrush(C(40, 180, 70)); IntPtr hatch = CreateHatchBrush(5, C(30, 30, 200));
    IntPtr blue = CreatePen(0, 4, C(20, 40, 200)); IntPtr dash = CreatePen(1, 1, C(0, 0, 0)); IntPtr thick = CreatePen(0, 10, C(200, 120, 0));
    SelectObject(dc, blue); SelectObject(dc, red); Rectangle(dc, 20, 20, 180, 120);
    SelectObject(dc, green); Ellipse(dc, 200, 20, 360, 120);
    SelectObject(dc, GetStockObject(0)); RoundRect(dc, 380, 20, 540, 120, 40, 30);
    SelectObject(dc, hatch); SetBkMode(dc, 2); SetBkColor(dc, C(250, 240, 200)); Rectangle(dc, 20, 140, 180, 240);
    SelectObject(dc, red); Pie(dc, 200, 140, 360, 240, 360, 190, 280, 140);
    SelectObject(dc, green); Chord(dc, 380, 140, 540, 240, 540, 190, 460, 140);
    SelectObject(dc, thick); Arc(dc, 20, 260, 180, 360, 180, 310, 100, 260);
    SelectObject(dc, dash); SetBkMode(dc, 1); MoveToEx(dc, 200, 260, IntPtr.Zero); LineTo(dc, 360, 360);
    SelectObject(dc, blue); SelectObject(dc, GetStockObject(5));
    Polygon(dc, new POINT[] { new POINT(380, 360), new POINT(460, 260), new POINT(540, 360) }, 3);
    SelectObject(dc, thick); PolyBezier(dc, new POINT[] { new POINT(20, 400), new POINT(120, 340), new POINT(220, 460), new POINT(320, 400) }, 4);
    SelectObject(dc, GetStockObject(7)); SelectObject(dc, GetStockObject(5));
    SaveDC(dc); IntersectClipRect(dc, 360, 380, 460, 460); ExcludeClipRect(dc, 390, 400, 430, 440); SelectObject(dc, red); Rectangle(dc, 340, 370, 480, 470); RestoreDC(dc, -1);
  }
  public static void Texts(IntPtr dc) {
    SetBkMode(dc, 1); SetTextColor(dc, C(20, 20, 20));
    IntPtr a = CreateFontW(-28, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 0, 0, "Arial");
    IntPtr b = CreateFontW(-22, 0, 0, 0, 700, 1, 0, 0, 1, 0, 0, 0, 0, "Times New Roman");
    IntPtr c = CreateFontW(36, 0, 0, 0, 400, 0, 1, 0, 1, 0, 0, 0, 0, "Calibri");
    IntPtr d = CreateFontW(-20, 0, 300, 300, 400, 0, 0, 1, 1, 0, 0, 0, 0, "Arial");
    SelectObject(dc, a); SetTextAlign(dc, 0); TextOutW(dc, 20, 10, "Top left, the quick brown fox", 29);
    SelectObject(dc, b); SetTextAlign(dc, 24); TextOutW(dc, 20, 90, "Baseline italic bold Times", 26);
    SelectObject(dc, c); SetTextAlign(dc, 8); SetTextColor(dc, C(180, 30, 30)); TextOutW(dc, 20, 150, "Bottom Calibri by cell", 22);
    SelectObject(dc, a); SetTextAlign(dc, 2); SetTextColor(dc, C(30, 120, 30)); TextOutW(dc, 520, 190, "right aligned", 13);
    SetTextAlign(dc, 6); SetTextColor(dc, C(30, 30, 160)); TextOutW(dc, 270, 240, "centered", 8);
    SelectObject(dc, d); SetTextAlign(dc, 0); SetTextColor(dc, C(0, 0, 0)); TextOutW(dc, 40, 330, "Turned thirty degrees, struck", 29);
    SetBkMode(dc, 2); SetBkColor(dc, C(255, 240, 150)); SelectObject(dc, a); TextOutW(dc, 300, 300, "Opaque back", 11);
  }
  public static void Paths(IntPtr dc, bool advanced) {
    SetPolyFillMode(dc, 1);
    IntPtr pen = CreatePen(0, 3, C(60, 0, 120)); IntPtr br = CreateSolidBrush(C(160, 200, 255));
    SelectObject(dc, pen); SelectObject(dc, br);
    BeginPath(dc); MoveToEx(dc, 20, 20, IntPtr.Zero); LineTo(dc, 200, 20); LineTo(dc, 200, 120); LineTo(dc, 20, 120); LineTo(dc, 20, 20); Ellipse(dc, 60, 40, 160, 100); EndPath(dc);
    StrokeAndFillPath(dc);
    SaveDC(dc);
    BeginPath(dc); Ellipse(dc, 240, 20, 400, 120); EndPath(dc); SelectClipPath(dc, 5);
    SelectObject(dc, CreateSolidBrush(C(255, 180, 60))); SelectObject(dc, GetStockObject(8)); Rectangle(dc, 220, 60, 420, 140);
    RestoreDC(dc, -1);
    TRIVERTEX[] v = new TRIVERTEX[2]; v[0].x = 20; v[0].y = 150; v[0].r = 0xff00; v[0].g = 0; v[0].b = 0; v[1].x = 220; v[1].y = 230; v[1].r = 0; v[1].g = 0; v[1].b = 0xff00;
    GradientFill(dc, v, 2, new GRADIENT_RECT[] { new GRADIENT_RECT() { ul = 0, lr = 1 } }, 1, 0);
    v[0].x = 240; v[1].x = 440;
    GradientFill(dc, v, 2, new GRADIENT_RECT[] { new GRADIENT_RECT() { ul = 0, lr = 1 } }, 1, 1);
    int w = 16, h = 16; byte[] bits = new byte[w * h * 3];
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) { int i = (y * w + x) * 3; bits[i] = (byte)(x * 16); bits[i + 1] = (byte)(y * 16); bits[i + 2] = (byte)(((x ^ y) & 1) * 255); }
    BITMAPINFO bi = new BITMAPINFO(); bi.size = 40; bi.w = w; bi.h = h; bi.planes = 1; bi.bits = 24;
    StretchDIBits(dc, 20, 250, 160, 120, 0, 0, w, h, bits, ref bi, 0, 0xCC0020);
    if (advanced) {
      SetGraphicsMode(dc, 2);
      XFORM x = new XFORM(); double a = 25 * Math.PI / 180; x.a = (float)Math.Cos(a); x.b = (float)Math.Sin(a); x.c = -(float)Math.Sin(a); x.d = (float)Math.Cos(a); x.e = 300; x.f = 240;
      SetWorldTransform(dc, ref x);
      SelectObject(dc, CreatePen(0, 6, C(0, 120, 120))); SelectObject(dc, CreateSolidBrush(C(200, 250, 220))); Rectangle(dc, 0, 0, 140, 80); Ellipse(dc, 20, 10, 120, 70);
      SelectObject(dc, CreateFontW(-18, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 0, 0, "Arial")); SetBkMode(dc, 1); SetTextColor(dc, 0); SetTextAlign(dc, 0); TextOutW(dc, 10, 90, "world turned", 12);
    }
  }
  public static void MapModes(IntPtr dc) {
    SetMapMode(dc, 3); // hundredths of a millimeter, y up
    IntPtr br = CreateSolidBrush(C(255, 200, 200)); IntPtr pen = CreatePen(0, 50, C(150, 0, 0));
    SelectObject(dc, pen); SelectObject(dc, br); Rectangle(dc, 500, -500, 5500, -3000);
    SetBkMode(dc, 1); SelectObject(dc, CreateFontW(-600, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 0, 0, "Arial")); SetTextColor(dc, 0); TextOutW(dc, 700, -900, "himetric", 8);
    SetMapMode(dc, 8); SetWindowOrgEx(dc, 0, 0, IntPtr.Zero); SetWindowExtEx(dc, 1000, 1000, IntPtr.Zero); SetViewportOrgEx(dc, 400, 40, IntPtr.Zero); SetViewportExtEx(dc, 200, 160, IntPtr.Zero);
    SelectObject(dc, CreatePen(0, 8, C(0, 0, 120))); SelectObject(dc, CreateSolidBrush(C(200, 220, 255))); Ellipse(dc, 100, 100, 900, 900);
    SelectObject(dc, CreateFontW(-120, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 0, 0, "Arial")); SetTextColor(dc, C(0, 0, 200)); TextOutW(dc, 250, 440, "squeezed", 8);
  }
  public static void WmfShapes(IntPtr dc) {
    SetMapMode(dc, 8); SetWindowOrgEx(dc, 0, 0, IntPtr.Zero); SetWindowExtEx(dc, 560, 480, IntPtr.Zero);
    Shapes(dc);
    SetBkMode(dc, 1); SelectObject(dc, CreateFontW(-22, 0, 0, 0, 700, 0, 0, 0, 0, 0, 0, 0, 0, "Arial")); SetTextColor(dc, C(120, 0, 120)); SetTextAlign(dc, 0);
    TextOutW(dc, 40, 440, "WMF text here", 13);
  }
}
"@

$w = 560; $h = 480
function Emf([string]$name, [scriptblock]$body) {
  $dcRef = [G]::GetDC([IntPtr]::Zero)
  $path = Join-Path $Out "$name.emf"
  $emf = [G]::EmfOpen($path, 14817, 12700)
  & $body $emf
  $done = [G]::CloseEnhMetaFile($emf)
  [void][G]::DeleteEnhMetaFile($done)
  [void][G]::ReleaseDC([IntPtr]::Zero, $dcRef)
}
Emf 'gdi-shapes' { param($dc) [G]::Shapes($dc) }
Emf 'gdi-text' { param($dc) [G]::Texts($dc) }
Emf 'gdi-paths' { param($dc) [G]::Paths($dc, $true) }
Emf 'gdi-maps' { param($dc) [G]::MapModes($dc) }

$wmfDc = [G]::CreateMetaFileW((Join-Path $Out 'wmf-raw.wmf'))
[G]::WmfShapes($wmfDc)
$done = [G]::CloseMetaFile($wmfDc); [void][G]::DeleteMetaFile($done)
# A placeable header lets every reader know the picture's size.
$raw = [IO.File]::ReadAllBytes((Join-Path $Out 'wmf-raw.wmf'))
$head = New-Object byte[] 22
[BitConverter]::GetBytes([uint32]2596720087).CopyTo($head, 0)
[BitConverter]::GetBytes([int16]0).CopyTo($head, 6); [BitConverter]::GetBytes([int16]0).CopyTo($head, 8)
[BitConverter]::GetBytes([int16]560).CopyTo($head, 10); [BitConverter]::GetBytes([int16]480).CopyTo($head, 12)
[BitConverter]::GetBytes([uint16]96).CopyTo($head, 14)
$sum = 0; for ($i = 0; $i -lt 20; $i += 2) { $sum = $sum -bxor [BitConverter]::ToUInt16($head, $i) }
[BitConverter]::GetBytes([uint16]$sum).CopyTo($head, 20)
[IO.File]::WriteAllBytes((Join-Path $Out 'wmf-placeable.wmf'), [byte[]]($head + $raw))
Remove-Item (Join-Path $Out 'wmf-raw.wmf')

# GDI+ recording: only its own records, both kinds together, and the older kind alone.
function Plus([string]$name, $type) {
  $bmp = New-Object System.Drawing.Bitmap 10, 10
  $g0 = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g0.GetHdc()
  $rect = New-Object System.Drawing.RectangleF 0, 0, 560, 480
  $mf = New-Object System.Drawing.Imaging.Metafile((Join-Path $Out "$name.emf"), $hdc, $rect, [System.Drawing.Imaging.MetafileFrameUnit]::Pixel, $type)
  $g0.ReleaseHdc($hdc); $g0.Dispose(); $bmp.Dispose()
  $g = [System.Drawing.Graphics]::FromImage($mf)
  $g.SmoothingMode = 'AntiAlias'
  $g.FillRectangle((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 200, 40, 40))), 20, 20, 160, 100)
  $g.FillRectangle((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(128, 40, 40, 200))), 100, 60, 160, 100)
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 0, 120, 0)), 5
  $g.DrawEllipse($pen, 300, 20, 160, 100)
  $pen2 = New-Object System.Drawing.Pen ([System.Drawing.Color]::Black), 3
  $pen2.DashStyle = 'Dash'
  $g.DrawLine($pen2, 20, 190, 260, 190)
  $lin = New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.Point 20, 210), (New-Object System.Drawing.Point 260, 210), ([System.Drawing.Color]::Yellow), ([System.Drawing.Color]::DarkBlue))
  $g.FillRectangle($lin, 20, 210, 240, 70)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddEllipse(300, 180, 180, 110)
  $pg = New-Object System.Drawing.Drawing2D.PathGradientBrush $path
  $pg.CenterColor = [System.Drawing.Color]::White
  $pg.SurroundColors = @([System.Drawing.Color]::DarkRed)
  $g.FillPath($pg, $path)
  $font = New-Object System.Drawing.Font 'Arial', 18
  $g.DrawString('GDI+ string in Arial', $font, [System.Drawing.Brushes]::Black, 20, 300)
  $font2 = New-Object System.Drawing.Font 'Times New Roman', 16, ([System.Drawing.FontStyle]::Italic)
  $g.DrawString('Times italic, wrapped within a rectangle that is too narrow for one line', $font2, [System.Drawing.Brushes]::DarkBlue, (New-Object System.Drawing.RectangleF 300, 300, 220, 80))
  $s = $g.Save()
  $g.TranslateTransform(120, 400); $g.RotateTransform(-15)
  $g.FillRectangle([System.Drawing.Brushes]::LightGreen, -80, -25, 160, 50)
  $g.DrawString('turned', $font, [System.Drawing.Brushes]::Black, -40, -18)
  $g.Restore($s)
  $g.SetClip((New-Object System.Drawing.Rectangle 300, 390, 80, 60))
  $g.FillEllipse([System.Drawing.Brushes]::Orange, 280, 380, 120, 80)
  $g.ResetClip()
  $bits = New-Object System.Drawing.Bitmap 8, 8
  for ($y = 0; $y -lt 8; $y++) { for ($x = 0; $x -lt 8; $x++) { $bits.SetPixel($x, $y, [System.Drawing.Color]::FromArgb(255, $x * 30, $y * 30, 128)) } }
  $g.InterpolationMode = 'NearestNeighbor'
  $g.DrawImage($bits, 420, 390, 80, 60)
  $g.Dispose(); $mf.Dispose()
}
Plus 'plus-only' ([System.Drawing.Imaging.EmfType]::EmfPlusOnly)
Plus 'plus-dual' ([System.Drawing.Imaging.EmfType]::EmfPlusDual)
Plus 'plus-gdi' ([System.Drawing.Imaging.EmfType]::EmfOnly)

# The picture to compare against, as Windows draws it.
Get-ChildItem $Out -Include *.emf, *.wmf -Recurse | ForEach-Object {
  $mf = [System.Drawing.Image]::FromFile($_.FullName)
  $hdr = ([System.Drawing.Imaging.Metafile]$mf).GetMetafileHeader()
  $bmp = New-Object System.Drawing.Bitmap 1120, 960, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::White)
  $g.SmoothingMode = 'AntiAlias'
  $g.DrawImage($mf, (New-Object System.Drawing.Rectangle 0, 0, 1120, 960))
  $g.Dispose()
  $bmp.Save(($_.FullName + '.ref.png'), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose(); $mf.Dispose()
  "$($_.Name): $($hdr.Type) dpi $($hdr.DpiX) x $($hdr.DpiY) bounds $($hdr.Bounds) size $($_.Length)"
}
