// Thumbnails and the preview pane in File Explorer, for PDF files.
//
// This code never reads a PDF. Explorer loads handlers like this one into its own helper processes, and
// a PDF can come from anywhere, so each page is drawn by a separate run of Folio, in its sandbox, with a
// time limit, and only the finished picture comes back here.
//
// Build with build.cmd, which needs only what ships with Windows. Register with register-shell.ps1.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("Folio shell handlers")]
[assembly: System.Reflection.AssemblyVersion("0.1.0.0")]

namespace Folio.Shell
{
    public enum WTS_ALPHATYPE { WTSAT_UNKNOWN = 0, WTSAT_RGB = 1, WTSAT_ARGB = 2 }

    [ComImport, Guid("e357fccd-a995-4576-b01f-234630154e96"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IThumbnailProvider
    {
        void GetThumbnail(uint cx, out IntPtr phbmp, out WTS_ALPHATYPE pdwAlpha);
    }

    [ComImport, Guid("b824b49d-22ac-4161-ac8a-9916e8fa3f7f"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IInitializeWithStream
    {
        void Initialize(IStream pstream, uint grfMode);
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int left, top, right, bottom; }

    [ComImport, Guid("8895b1c6-b41f-4c1c-a562-0d564250836f"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IPreviewHandler
    {
        void SetWindow(IntPtr hwnd, ref RECT prc);
        void SetRect(ref RECT prc);
        void DoPreview();
        void Unload();
        void SetFocus();
        void QueryFocus(out IntPtr phwnd);
        [PreserveSig] int TranslateAccelerator(IntPtr pmsg);
    }

    [ComImport, Guid("00000114-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IOleWindow
    {
        void GetWindow(out IntPtr phwnd);
        void ContextSensitiveHelp([MarshalAs(UnmanagedType.Bool)] bool fEnterMode);
    }

    [ComImport, Guid("fc4801a3-2ba9-11cf-a229-00aa003d7352"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IObjectWithSite
    {
        void SetSite([MarshalAs(UnmanagedType.IUnknown)] object pUnkSite);
        void GetSite(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppvSite);
    }

    /// <summary>Draws one page by running Folio, and gives back the picture.</summary>
    public static class PageRenderer
    {
        const int TimeLimitMs = 20000;
        const int MaxFileBytes = 512 * 1024 * 1024;

        /// <summary>The program that draws, from the registry, next to this library, or for tests from the environment.</summary>
        static string Program()
        {
            string fromTest = Environment.GetEnvironmentVariable("FOLIO_SHELL_RENDERER");
            if (!string.IsNullOrEmpty(fromTest)) return fromTest;
            using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Folio\Shell"))
            {
                string value = key == null ? null : key.GetValue("Renderer") as string;
                if (!string.IsNullOrEmpty(value)) return value;
            }
            string here = Path.GetDirectoryName(typeof(PageRenderer).Assembly.Location);
            return Path.Combine(here, "Folio.exe");
        }

        /// <summary>Reads an IStream to a private temporary file, since that is all another process can read.</summary>
        public static string ToTempFile(IStream stream)
        {
            string folder = Path.Combine(Path.GetTempPath(), "folio-shell-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(folder);
            string path = Path.Combine(folder, "in.pdf");
            byte[] buffer = new byte[1 << 16];
            IntPtr readPtr = Marshal.AllocHGlobal(sizeof(int));
            try
            {
                using (FileStream file = new FileStream(path, FileMode.CreateNew, FileAccess.Write))
                {
                    long total = 0;
                    while (true)
                    {
                        stream.Read(buffer, buffer.Length, readPtr);
                        int n = Marshal.ReadInt32(readPtr);
                        if (n <= 0) break;
                        total += n;
                        if (total > MaxFileBytes) throw new InvalidDataException("The file is too large to draw here.");
                        file.Write(buffer, 0, n);
                    }
                }
            }
            finally
            {
                Marshal.FreeHGlobal(readPtr);
            }
            return path;
        }

        static string Quote(string s)
        {
            return "\"" + s.Replace("\"", "\\\"") + "\"";
        }

        public static Bitmap Draw(string pdf, int page, int size)
        {
            string png = Path.Combine(Path.GetDirectoryName(pdf), "page-" + page + "-" + size + ".png");
            ProcessStartInfo start = new ProcessStartInfo(Program())
            {
                Arguments = "--folio-render " + Quote(pdf) + " " + Quote(png) + " " + size + " " + page,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            };
            // Electron's own switch, in case something set it in the environment Explorer runs in.
            start.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            using (Process p = Process.Start(start))
            {
                if (!p.WaitForExit(TimeLimitMs))
                {
                    try { p.Kill(); } catch (Exception) { /* It may have just finished. */ }
                    throw new TimeoutException("Drawing the page took too long.");
                }
                if (p.ExitCode != 0) throw new InvalidDataException("The page could not be drawn.");
            }
            // Read it whole, so the temporary file can go right away.
            using (MemoryStream memory = new MemoryStream(File.ReadAllBytes(png)))
            using (Bitmap decoded = new Bitmap(memory))
            {
                return new Bitmap(decoded);
            }
        }

        public static void Forget(string pdf)
        {
            if (pdf == null) return;
            try { Directory.Delete(Path.GetDirectoryName(pdf), true); } catch (Exception) { /* The system clears its temporary folder in time. */ }
        }
    }

    [ComVisible(true), Guid("3b3c3a55-6e0d-4b41-9c4a-5f2b8ec4f2a1"), ClassInterface(ClassInterfaceType.None)]
    public class ThumbnailProvider : IThumbnailProvider, IInitializeWithStream
    {
        IStream source;

        public void Initialize(IStream pstream, uint grfMode)
        {
            source = pstream;
        }

        public void GetThumbnail(uint cx, out IntPtr phbmp, out WTS_ALPHATYPE pdwAlpha)
        {
            phbmp = IntPtr.Zero;
            pdwAlpha = WTS_ALPHATYPE.WTSAT_RGB;
            string pdf = PageRenderer.ToTempFile(source);
            try
            {
                using (Bitmap page = PageRenderer.Draw(pdf, 1, (int)cx))
                {
                    phbmp = page.GetHbitmap(Color.White);
                }
            }
            finally
            {
                PageRenderer.Forget(pdf);
                if (Marshal.IsComObject(source)) Marshal.ReleaseComObject(source);
                source = null;
            }
        }
    }

    [ComVisible(true), Guid("8d6d9c1e-2f64-4a55-9d3e-7d1b0c6a42b7"), ClassInterface(ClassInterfaceType.None)]
    public class PreviewHandler : IPreviewHandler, IOleWindow, IObjectWithSite, IInitializeWithStream
    {
        IStream source;
        IntPtr parent;
        Rectangle bounds;
        object site;
        string pdf;
        int page = 1;
        Panel panel;
        PictureBox picture;
        Label note;
        Button previous;
        Button next;

        [DllImport("user32.dll")] static extern IntPtr SetParent(IntPtr child, IntPtr parent);
        [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr hwnd);
        [DllImport("user32.dll")] static extern IntPtr GetFocus();

        public void Initialize(IStream pstream, uint grfMode)
        {
            source = pstream;
        }

        public void SetWindow(IntPtr hwnd, ref RECT prc)
        {
            parent = hwnd;
            bounds = Rectangle.FromLTRB(prc.left, prc.top, prc.right, prc.bottom);
            if (panel != null)
            {
                SetParent(panel.Handle, parent);
                panel.Bounds = bounds;
            }
        }

        public void SetRect(ref RECT prc)
        {
            bounds = Rectangle.FromLTRB(prc.left, prc.top, prc.right, prc.bottom);
            if (panel != null) panel.Bounds = bounds;
        }

        public void DoPreview()
        {
            panel = new Panel { BackColor = SystemColors.Window, Bounds = bounds };
            picture = new PictureBox { SizeMode = PictureBoxSizeMode.Zoom, Dock = DockStyle.Fill, BackColor = SystemColors.Window };
            FlowLayoutPanel bar = new FlowLayoutPanel { Dock = DockStyle.Bottom, Height = 30, FlowDirection = FlowDirection.LeftToRight };
            previous = new Button { Text = "Previous", Width = 80, AccessibleName = "Previous page" };
            next = new Button { Text = "Next", Width = 80, AccessibleName = "Next page" };
            note = new Label { AutoSize = true, Padding = new Padding(6, 6, 0, 0) };
            previous.Click += delegate { Show(page - 1); };
            next.Click += delegate { Show(page + 1); };
            bar.Controls.Add(previous);
            bar.Controls.Add(next);
            bar.Controls.Add(note);
            panel.Controls.Add(picture);
            panel.Controls.Add(bar);
            SetParent(panel.Handle, parent);
            panel.Visible = true;
            try
            {
                pdf = PageRenderer.ToTempFile(source);
                Show(1);
            }
            catch (Exception e)
            {
                note.Text = e.Message;
            }
        }

        void Show(int wanted)
        {
            if (wanted < 1) return;
            try
            {
                int longest = Math.Max(Math.Max(panel.Width, panel.Height - 30), 200);
                Bitmap drawn = PageRenderer.Draw(pdf, wanted, longest);
                Image old = picture.Image;
                picture.Image = drawn;
                if (old != null) old.Dispose();
                page = wanted;
                note.Text = "Page " + page;
            }
            catch (Exception)
            {
                // Past the last page, there is nothing to draw, and the page shown stays.
                note.Text = "Page " + page;
            }
        }

        public void Unload()
        {
            if (panel != null)
            {
                if (picture.Image != null) picture.Image.Dispose();
                panel.Dispose();
                panel = null;
            }
            PageRenderer.Forget(pdf);
            pdf = null;
            if (source != null)
            {
                if (Marshal.IsComObject(source)) Marshal.ReleaseComObject(source);
                source = null;
            }
        }

        public void SetFocus()
        {
            if (panel != null) SetFocus(panel.Handle);
        }

        public void QueryFocus(out IntPtr phwnd)
        {
            phwnd = GetFocus();
        }

        public int TranslateAccelerator(IntPtr pmsg)
        {
            return 1; // S_FALSE: this has no shortcuts of its own.
        }

        public void GetWindow(out IntPtr phwnd)
        {
            phwnd = panel != null ? panel.Handle : parent;
        }

        public void ContextSensitiveHelp(bool fEnterMode) { }

        public void SetSite(object pUnkSite)
        {
            site = pUnkSite;
        }

        public void GetSite(ref Guid riid, out object ppvSite)
        {
            ppvSite = site;
        }

        /// <summary>For tests: whether a picture is showing, and what.</summary>
        public Image ShownForTest { get { return picture == null ? null : picture.Image; } }
    }
}
