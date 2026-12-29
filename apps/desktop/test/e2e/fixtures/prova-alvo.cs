// A tiny WinForms window used ONLY by pc-real-check.mjs as a target the test owns: a titled window with one TextBox ("Campo de prova")
// that exposes UI Automation's ValuePattern (classic Notepad's Edit does not). Compiled by Windows PowerShell's own C# compiler into the
// temp dir; closed by PID by the script. Arguments: <title> <initial text> [front|shell <pidFile>].
//   front: brings its own window to the front without sending any input (AttachThreadInput + SetForegroundWindow on ITS OWN window).
//   shell: the same, then starts a Windows PowerShell console window (so the new window is allowed to come to the front), writes that
//          process id to <pidFile> and hides its own form. The script closes both by PID.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class ProvaAlvo
{
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    static void Front(Form f)
    {
        uint pid;
        uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        uint me = GetCurrentThreadId();
        AttachThreadInput(me, fgThread, true);
        f.TopMost = true;
        f.Activate();
        SetForegroundWindow(f.Handle);
        BringWindowToTop(f.Handle);
        f.TopMost = false;
        AttachThreadInput(me, fgThread, false);
    }

    [STAThread]
    public static void Main(string[] a)
    {
        string title = a.Length > 0 ? a[0] : "JARBAS-PROVA-ALVO";
        string initial = a.Length > 1 ? a[1] : "";
        string mode = a.Length > 2 ? a[2] : "";
        var f = new Form { Text = title, Width = 460, Height = 120, StartPosition = FormStartPosition.Manual, Location = new Point(120, 120) };
        var t = new TextBox { Text = initial, Dock = DockStyle.Top, AccessibleName = "Campo de prova", Name = "campo" };
        // a WinForms TextBox built without a target framework attribute ignores Ctrl+A (old quirk): select all like every other program does
        t.KeyDown += (s, e) => { if (e.Control && e.KeyCode == Keys.A) { t.SelectAll(); e.SuppressKeyPress = true; } };
        f.Controls.Add(t);
        f.Shown += (s, e) =>
        {
            if (mode == "front" || mode == "shell") Front(f);
            if (mode == "shell")
            {
                var p = Process.Start(new ProcessStartInfo("powershell.exe", "-NoLogo -NoExit") { UseShellExecute = true });
                if (a.Length > 3) File.WriteAllText(a[3], p.Id.ToString());
                var tm = new Timer { Interval = 2000 };
                tm.Tick += (x, y) => { tm.Stop(); f.Hide(); };
                tm.Start();
            }
        };
        Application.Run(f);
    }
}
