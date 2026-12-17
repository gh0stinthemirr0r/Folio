// Calls the Explorer handlers the way Explorer does, by their COM interfaces, with no registration, so
// checking them changes nothing on the machine. Used by tools/shell-smoke.mjs.
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Threading;
using System.Windows.Forms;
using Folio.Shell;

class FileIStream : IStream
{
    readonly FileStream file;
    public FileIStream(string path) { file = File.OpenRead(path); }
    public void Read(byte[] pv, int cb, IntPtr pcbRead)
    {
        int n = file.Read(pv, 0, cb);
        if (pcbRead != IntPtr.Zero) Marshal.WriteInt32(pcbRead, n);
    }
    public void Write(byte[] pv, int cb, IntPtr pcbWritten) { throw new NotSupportedException(); }
    public void Seek(long dlibMove, int dwOrigin, IntPtr plibNewPosition) { file.Seek(dlibMove, (SeekOrigin)dwOrigin); }
    public void SetSize(long libNewSize) { throw new NotSupportedException(); }
    public void CopyTo(IStream pstm, long cb, IntPtr pcbRead, IntPtr pcbWritten) { throw new NotSupportedException(); }
    public void Commit(int grfCommitFlags) { }
    public void Revert() { }
    public void LockRegion(long libOffset, long cb, int dwLockType) { }
    public void UnlockRegion(long libOffset, long cb, int dwLockType) { }
    public void Stat(out System.Runtime.InteropServices.ComTypes.STATSTG pstatstg, int grfStatFlag) { pstatstg = new System.Runtime.InteropServices.ComTypes.STATSTG(); }
    public void Clone(out IStream ppstm) { throw new NotSupportedException(); }
}

static class ShellTest
{
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);

    static int Failures;

    static void Check(string name, bool ok, string detail)
    {
        Console.WriteLine((ok ? "ok   " : "FAIL ") + name + (detail == "" ? "" : ": " + detail));
        if (!ok) Failures++;
    }

    static int Colors(Bitmap b)
    {
        System.Collections.Generic.HashSet<int> seen = new System.Collections.Generic.HashSet<int>();
        for (int y = 0; y < b.Height; y += 3)
            for (int x = 0; x < b.Width; x += 3)
                seen.Add(b.GetPixel(x, y).ToArgb());
        return seen.Count;
    }

    [STAThread]
    static int Main(string[] args)
    {
        string pdf = args[0];
        string outDir = args[1];

        IThumbnailProvider thumbnail = new ThumbnailProvider();
        ((IInitializeWithStream)thumbnail).Initialize(new FileIStream(pdf), 0);
        IntPtr hbmp;
        WTS_ALPHATYPE alpha;
        thumbnail.GetThumbnail(256, out hbmp, out alpha);
        Check("a thumbnail comes back", hbmp != IntPtr.Zero, "");
        using (Bitmap b = Image.FromHbitmap(hbmp))
        {
            Check("at the size asked for", Math.Max(b.Width, b.Height) == 256, b.Width + "x" + b.Height);
            int colors = Colors(b);
            Check("with something on it", colors > 2, colors + " colors");
            b.Save(Path.Combine(outDir, "thumbnail.png"), ImageFormat.Png);
        }
        DeleteObject(hbmp);

        Form host = new Form { Width = 600, Height = 800, ShowInTaskbar = false, Opacity = 0 };
        host.Show();
        PreviewHandler preview = new PreviewHandler();
        ((IInitializeWithStream)preview).Initialize(new FileIStream(pdf), 0);
        RECT rect = new RECT { left = 0, top = 0, right = 580, bottom = 760 };
        ((IPreviewHandler)preview).SetWindow(host.Handle, ref rect);
        ((IPreviewHandler)preview).DoPreview();
        Application.DoEvents();
        Check("the preview shows a page", preview.ShownForTest != null, "");
        if (preview.ShownForTest != null)
        {
            using (Bitmap copy = new Bitmap(preview.ShownForTest))
            {
                Check("it has something on it", Colors(copy) > 2, copy.Width + "x" + copy.Height);
                copy.Save(Path.Combine(outDir, "preview.png"), ImageFormat.Png);
            }
        }
        IntPtr window;
        ((IOleWindow)preview).GetWindow(out window);
        Check("it has a window of its own", window != host.Handle && window != IntPtr.Zero, "");
        RECT smaller = new RECT { left = 0, top = 0, right = 300, bottom = 400 };
        ((IPreviewHandler)preview).SetRect(ref smaller);
        ((IPreviewHandler)preview).Unload();
        host.Close();

        // A broken file is a refusal, not a crash in Explorer's process.
        string broken = Path.Combine(outDir, "broken.pdf");
        File.WriteAllText(broken, "This is not a PDF");
        IThumbnailProvider second = new ThumbnailProvider();
        ((IInitializeWithStream)second).Initialize(new FileIStream(broken), 0);
        bool refused = false;
        try
        {
            IntPtr h;
            WTS_ALPHATYPE a;
            second.GetThumbnail(128, out h, out a);
        }
        catch (Exception)
        {
            refused = true;
        }
        Check("a broken file gets an error, which Explorer shows as a plain icon", refused, "");

        Console.WriteLine(Failures == 0 ? "All passed" : Failures + " failed");
        return Failures == 0 ? 0 : 1;
    }
}
