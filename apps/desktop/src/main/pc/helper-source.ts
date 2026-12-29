/*
 * The native half of "Computador" (the brain's eyes and hands on the Windows desktop): a C# class compiled once by
 * Windows PowerShell (Add-Type) in a long-lived helper process, spoken to over stdin/stdout in JSON lines.
 *
 * It only does what main asks, and it refuses on its own (defense in depth, main checks first):
 * - mouse input that lands on a window of a forbidden process (the Jarbas app itself: its confirmation bars must only
 *   ever be clicked by the user);
 * - keyboard input while the foreground window belongs to a forbidden process or a blocked program (terminals, the
 *   Run box, the Start search: typing there would run commands around the confirmation card).
 * Media keys (play/pause, next, volume) are global and skip the foreground check.
 *
 * Coordinates are physical pixels of the virtual screen (the helper is per-monitor DPI aware). No elevation, no network,
 * no files: the screenshot travels back as base64 JPEG.
 */

export const HELPER_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

public static class JarbasPc {
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  delegate bool MonitorProc(IntPtr m, IntPtr hdc, IntPtr r, IntPtr d);

  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO mi);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorProc cb, IntPtr d);
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
  [DllImport("kernel32.dll")] static extern uint GetTickCount();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);

  static readonly JavaScriptSerializer J = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
  static readonly HashSet<uint> ForbidPids = new HashSet<uint>();
  static readonly HashSet<string> BlockTypeProcs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
  static readonly HashSet<string> BlockPointerProcs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
  static readonly HashSet<ushort> Extended = new HashSet<ushort> { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D, 0x6F, 0x90, 0xA3, 0xA5, 0xAD, 0xAE, 0xAF, 0xB0, 0xB1, 0xB2, 0xB3 };

  public static void Run() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (Exception) { }
    try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (Exception) { }
    var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    output.AutoFlush = true;
    output.NewLine = "\n";
    output.WriteLine("{\"ready\":true}");
    string line;
    while ((line = input.ReadLine()) != null) {
      object id = null;
      Dictionary<string, object> res;
      try {
        var req = J.Deserialize<Dictionary<string, object>>(line);
        if (req.ContainsKey("id")) id = req["id"];
        // the system tick at the start and end of every input action: the caller tells its own input from the user's
        // by these (LASTINPUTINFO is on the same clock); read-only ops and UI Automation patterns do not touch that timer
        string op = req.ContainsKey("op") ? (string)req["op"] : "";
        bool isInput = op == "click" || op == "type" || op == "key" || op == "scroll" || op == "focus";
        uint t0 = GetTickCount();
        res = Handle(req);
        if (isInput) { res["t0"] = (long)t0; res["t1"] = (long)GetTickCount(); }
      } catch (Exception e) {
        res = Err("exception:" + e.GetType().Name);
      }
      res["id"] = id;
      output.WriteLine(J.Serialize(res));
    }
  }

  static Dictionary<string, object> Ok() { return new Dictionary<string, object> { { "ok", true } }; }
  static Dictionary<string, object> Err(string e) { return new Dictionary<string, object> { { "ok", false }, { "error", e } }; }
  static int I(Dictionary<string, object> r, string k, int d) { return r.ContainsKey(k) && r[k] != null ? Convert.ToInt32(r[k]) : d; }
  static long L(Dictionary<string, object> r, string k) { return r.ContainsKey(k) && r[k] != null ? Convert.ToInt64(r[k]) : 0; }
  static bool B(Dictionary<string, object> r, string k) { return r.ContainsKey(k) && r[k] is bool && (bool)r[k]; }

  static Dictionary<string, object> Handle(Dictionary<string, object> r) {
    switch ((string)r["op"]) {
      case "config": return Config(r);
      case "fg": {
        var d = WinInfo(GetForegroundWindow());
        d["focus"] = Within(() => { var f = AutomationElement.FocusedElement; return f == null ? "" : Clean(f.Current.Name); }, 1500, "");
        return d;
      }
      case "monitors": { var d = Ok(); d["monitors"] = MonitorList(); return d; }
      case "shot": return Shot(r);
      case "elements": return Elements(r);
      case "probe": return Probe(I(r, "x", 0), I(r, "y", 0));
      case "click": return Click(r);
      case "type": return TypeText(r.ContainsKey("text") ? (string)r["text"] : "");
      case "key": return Key(r);
      case "scroll": return Scroll(r);
      case "windows": return Windows();
      case "focus": return Focus(new IntPtr(Convert.ToInt64(r["hwnd"])));
      case "idle": return Idle();
      case "invoke": return InvokeEl(I(r, "n", 0), L(r, "hwnd"));
      case "set_value": return SetValueEl(I(r, "n", 0), L(r, "hwnd"), r.ContainsKey("text") ? (string)r["text"] : "");
      default: return Err("unknown_op");
    }
  }

  static Dictionary<string, object> Config(Dictionary<string, object> r) {
    ForbidPids.Clear();
    BlockTypeProcs.Clear();
    BlockPointerProcs.Clear();
    if (r.ContainsKey("blockPointerProcs")) foreach (var p in (System.Collections.ArrayList)r["blockPointerProcs"]) BlockPointerProcs.Add((string)p);
    if (r.ContainsKey("forbidPids")) foreach (var p in (System.Collections.ArrayList)r["forbidPids"]) ForbidPids.Add(Convert.ToUInt32(p));
    if (r.ContainsKey("blockTypeProcs")) foreach (var p in (System.Collections.ArrayList)r["blockTypeProcs"]) BlockTypeProcs.Add((string)p);
    return Ok();
  }

  // ---- idle ----

  // ms since the last keyboard or mouse input of the session (ours included: the caller discounts its own input).
  // Both counters are 32-bit tick counts that wrap every ~49.7 days: the difference is taken in unsigned math.
  static Dictionary<string, object> Idle() {
    var li = new LASTINPUTINFO();
    li.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref li)) return Err("idle_unavailable");
    uint now = GetTickCount();
    uint idle = unchecked(now - li.dwTime);
    var d = Ok();
    d["idleMs"] = (long)idle;
    d["tick"] = (long)now;
    d["last"] = (long)li.dwTime;
    return d;
  }

  // ---- windows ----

  static uint PidOf(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return pid; }
  static string ProcName(uint pid) { try { return Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { return ""; } }
  static string Text(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
  static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  static IntPtr Root(IntPtr h) { if (h == IntPtr.Zero) return h; var r = GetAncestor(h, 2); return r == IntPtr.Zero ? h : r; }

  static Dictionary<string, object> WinInfo(IntPtr h) {
    var d = Ok();
    h = Root(h);
    uint pid = h == IntPtr.Zero ? 0 : PidOf(h);
    d["hwnd"] = h.ToInt64();
    d["pid"] = pid;
    d["proc"] = pid == 0 ? "" : ProcName(pid);
    d["title"] = h == IntPtr.Zero ? "" : Text(h);
    d["cls"] = h == IntPtr.Zero ? "" : Cls(h);
    return d;
  }

  static bool Cloaked(IntPtr h) { int v; return DwmGetWindowAttribute(h, 14, out v, 4) == 0 && v != 0; }

  static Dictionary<string, object> Windows() {
    var list = new List<object>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || Cloaked(h)) return true;
      int ex = GetWindowLong(h, -20);
      if ((ex & 0x80) != 0) return true; // WS_EX_TOOLWINDOW
      if (GetWindow(h, 4) != IntPtr.Zero && (ex & 0x40000) == 0) return true; // owned, not WS_EX_APPWINDOW
      string t = Text(h);
      if (t.Length == 0) return true;
      uint pid = PidOf(h);
      list.Add(new Dictionary<string, object> { { "hwnd", h.ToInt64() }, { "title", t }, { "proc", ProcName(pid) }, { "pid", pid }, { "min", IsIconic(h) } });
      return list.Count < 60;
    }, IntPtr.Zero);
    var d = Ok();
    d["windows"] = list;
    return d;
  }

  static Dictionary<string, object> Focus(IntPtr h) {
    if (!IsWindow(h)) return Err("no_window");
    if (ForbidPids.Contains(PidOf(h))) return Err("jarbas_window");
    var fproc = ProcName(PidOf(h));
    if (fproc.Length == 0 || BlockPointerProcs.Contains(fproc)) return Err("blocked_app:" + fproc);
    if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE (never maximize)
    SetForegroundWindow(h);
    if (GetForegroundWindow() != h) {
      // the foreground lock: a key event from this process lets the next SetForegroundWindow through
      SendKeys(new ushort[] { 0x12 });
      SetForegroundWindow(h);
    }
    Thread.Sleep(150);
    var d = WinInfo(h);
    d["focused"] = Root(GetForegroundWindow()) == h;
    return d;
  }

  // ---- screen ----

  static List<object> MonitorList() {
    var list = new List<object>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (m, hdc, rc, data) => {
      var mi = new MONITORINFO();
      mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
      if (GetMonitorInfo(m, ref mi)) list.Add(new Dictionary<string, object> { { "x", mi.rcMonitor.Left }, { "y", mi.rcMonitor.Top }, { "w", mi.rcMonitor.Right - mi.rcMonitor.Left }, { "h", mi.rcMonitor.Bottom - mi.rcMonitor.Top }, { "primary", (mi.dwFlags & 1) != 0 } });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  static Dictionary<string, object> Shot(Dictionary<string, object> r) {
    var mons = MonitorList();
    if (mons.Count == 0) return Err("no_monitor");
    int idx = I(r, "mon", -1);
    if (idx < 0 || idx >= mons.Count) {
      idx = 0;
      var fm = new MONITORINFO();
      fm.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
      IntPtr mh = MonitorFromWindow(GetForegroundWindow(), 1);
      if (GetMonitorInfo(mh, ref fm)) {
        for (int i = 0; i < mons.Count; i++) {
          var c = (Dictionary<string, object>)mons[i];
          if ((int)c["x"] == fm.rcMonitor.Left && (int)c["y"] == fm.rcMonitor.Top) { idx = i; break; }
        }
      }
    }
    var mon = (Dictionary<string, object>)mons[idx];
    int x = (int)mon["x"], y = (int)mon["y"], w = (int)mon["w"], h = (int)mon["h"];
    int maxW = I(r, "maxw", 1280);
    double scale = Math.Min(1.0, (double)maxW / w);
    int tw = Math.Max(1, (int)Math.Round(w * scale)), th = Math.Max(1, (int)Math.Round(h * scale));
    string data;
    using (var full = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
      using (var small = new Bitmap(tw, th, PixelFormat.Format24bppRgb)) {
        using (var g2 = Graphics.FromImage(small)) {
          g2.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g2.DrawImage(full, 0, 0, tw, th);
        }
        using (var ms = new MemoryStream()) {
          var enc = Array.Find(ImageCodecInfo.GetImageEncoders(), c => c.MimeType == "image/jpeg");
          var ep = new EncoderParameters(1);
          ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 78L);
          small.Save(ms, enc, ep);
          data = Convert.ToBase64String(ms.ToArray());
        }
      }
    }
    var d = Ok();
    d["data"] = data;
    d["w"] = tw; d["h"] = th; d["x"] = x; d["y"] = y; d["pw"] = w; d["ph"] = h; d["scale"] = scale; d["mon"] = idx; d["count"] = mons.Count;
    return d;
  }

  // ---- UI Automation ----

  static T Within<T>(Func<T> fn, int ms, T fallback) {
    T result = fallback;
    var t = new Thread(() => { try { result = fn(); } catch (Exception) { } });
    t.IsBackground = true;
    t.SetApartmentState(ApartmentState.MTA);
    t.Start();
    return t.Join(ms) ? result : fallback;
  }

  static string Clean(string s) {
    if (s == null) return "";
    var sb = new StringBuilder();
    bool sp = false;
    foreach (char c in s) {
      if (char.IsWhiteSpace(c) || char.IsControl(c)) { if (!sp && sb.Length > 0) { sb.Append(' '); sp = true; } }
      else { sb.Append(c); sp = false; }
      if (sb.Length >= 120) break;
    }
    return sb.ToString().Trim();
  }

  static readonly ControlType[] Interactive = {
    ControlType.Button, ControlType.CheckBox, ControlType.ComboBox, ControlType.Edit, ControlType.Hyperlink, ControlType.ListItem,
    ControlType.MenuItem, ControlType.RadioButton, ControlType.Slider, ControlType.TabItem, ControlType.TreeItem, ControlType.SplitButton,
    ControlType.DataItem, ControlType.Document, ControlType.Spinner
  };

  // the elements of the last "elements" answer, by number (1-based in the caller): runtime ids, found again on demand
  static IntPtr LastHwnd = IntPtr.Zero;
  static List<int[]> LastIds = new List<int[]>();

  // only inside the window of the listing, and only if it is the window the caller recorded (hwnd): else null
  static AutomationElement Resolve(int n, long hwnd) {
    if (n < 1 || n > LastIds.Count || LastHwnd == IntPtr.Zero || LastHwnd.ToInt64() != hwnd || !IsWindow(LastHwnd)) return null;
    try { return AutomationElement.FromHandle(LastHwnd).FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.RuntimeIdProperty, LastIds[n - 1])); }
    catch (Exception) { return null; }
  }

  static string ElGuard(AutomationElement el, HashSet<string> blocked) {
    uint pid = (uint)el.Current.ProcessId;
    if (ForbidPids.Contains(pid)) return "jarbas_window";
    var proc = ProcName(pid);
    if (proc.Length == 0 || blocked.Contains(proc)) return "blocked_app:" + proc;
    return null;
  }

  // a click without coordinates: Invoke, else Toggle, else SelectItem; "no_pattern" lets the caller fall back to a real click
  static Dictionary<string, object> InvokeEl(int n, long hwnd) {
    return Within(() => {
      try {
        var el = Resolve(n, hwnd);
        if (el == null) return Err("no_element");
        var g = ElGuard(el, BlockPointerProcs);
        if (g != null) return Err(g);
        var ct = el.Current.ControlType;
        if (ct == ControlType.ListItem || ct == ControlType.DataItem || ct == ControlType.TreeItem) return Err("no_pattern");
        object p;
        var d = Ok();
        if (el.TryGetCurrentPattern(InvokePattern.Pattern, out p)) { ((InvokePattern)p).Invoke(); d["via"] = "invoke"; return d; }
        if (el.TryGetCurrentPattern(TogglePattern.Pattern, out p)) { ((TogglePattern)p).Toggle(); d["via"] = "toggle"; return d; }
        if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) { ((SelectionItemPattern)p).Select(); d["via"] = "select"; return d; }
        return Err("no_pattern");
      } catch (Exception) { return Err("pattern_failed"); }
    }, 5000, Err("timeout"));
  }

  // writes a field's value directly (never a password field, never a read-only one)
  static Dictionary<string, object> SetValueEl(int n, long hwnd, string text) {
    return Within(() => {
      try {
        var el = Resolve(n, hwnd);
        if (el == null) return Err("no_element");
        var g = ElGuard(el, BlockTypeProcs);
        if (g != null) return Err(g);
        if (el.Current.IsPassword) return Err("password_field");
        object p;
        if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out p)) return Err("no_value");
        var vp = (ValuePattern)p;
        if (vp.Current.IsReadOnly) return Err("no_value");
        vp.SetValue(text);
        return Ok();
      } catch (Exception) { return Err("pattern_failed"); }
    }, 5000, Err("timeout"));
  }

  static Dictionary<string, object> Elements(Dictionary<string, object> r) {
    IntPtr fg = r.ContainsKey("hwnd") ? new IntPtr(Convert.ToInt64(r["hwnd"])) : Root(GetForegroundWindow());
    var d = WinInfo(fg);
    int max = I(r, "max", 150);
    int bx = I(r, "x", int.MinValue), by = I(r, "y", int.MinValue), bw = I(r, "w", 0), bh = I(r, "h", 0);
    LastHwnd = IntPtr.Zero;
    LastIds = new List<int[]>();
    var ids = new List<int[]>();
    var els = Within(() => {
      var list = new List<object>();
      if (fg == IntPtr.Zero) return list;
      var root = AutomationElement.FromHandle(fg);
      var conds = new List<Condition>();
      foreach (var ct in Interactive) conds.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, ct));
      var cond = new AndCondition(new OrCondition(conds.ToArray()), new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
      var cr = new CacheRequest();
      cr.Add(AutomationElement.NameProperty);
      cr.Add(AutomationElement.ControlTypeProperty);
      cr.Add(AutomationElement.BoundingRectangleProperty);
      cr.Add(AutomationElement.IsEnabledProperty);
      cr.Add(AutomationElement.RuntimeIdProperty);
      cr.AutomationElementMode = AutomationElementMode.None;
      AutomationElementCollection all;
      using (cr.Activate()) all = root.FindAll(TreeScope.Descendants, cond);
      foreach (AutomationElement e in all) {
        var ct = (ControlType)e.GetCachedPropertyValue(AutomationElement.ControlTypeProperty);
        var name = Clean(e.GetCachedPropertyValue(AutomationElement.NameProperty) as string);
        var kind = ct.ProgrammaticName.Replace("ControlType.", "");
        if (name.Length == 0 && kind != "Edit" && kind != "ComboBox" && kind != "Document") continue;
        if (!(bool)e.GetCachedPropertyValue(AutomationElement.IsEnabledProperty)) continue;
        var rc = (System.Windows.Rect)e.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty);
        if (rc.IsEmpty || rc.Width < 3 || rc.Height < 3) continue;
        double cx = rc.X + rc.Width / 2, cy = rc.Y + rc.Height / 2;
        if (bw > 0 && (cx < bx || cy < by || cx >= bx + bw || cy >= by + bh)) continue;
        list.Add(new Dictionary<string, object> { { "name", name }, { "kind", kind }, { "x", (int)rc.X }, { "y", (int)rc.Y }, { "w", (int)rc.Width }, { "h", (int)rc.Height } });
        ids.Add((int[])e.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty));
        if (list.Count >= max) break;
      }
      return list;
    }, I(r, "timeout", 6000), null);
    if (els != null) { LastHwnd = Root(fg); LastIds = ids; }
    d["elements"] = els ?? new List<object>();
    d["timedOut"] = els == null;
    return d;
  }

  static Dictionary<string, object> Probe(int x, int y) {
    var p = new POINT { X = x, Y = y };
    var d = WinInfo(WindowFromPoint(p));
    var hit = Within(() => {
      var el = AutomationElement.FromPoint(new System.Windows.Point(x, y));
      for (int i = 0; i < 5 && el != null; i++) {
        var name = Clean(el.Current.Name);
        if (name.Length > 0) return new string[] { name, el.Current.ControlType.ProgrammaticName.Replace("ControlType.", "") };
        el = TreeWalker.ControlViewWalker.GetParent(el);
      }
      return new string[] { "", "" };
    }, 3000, new string[] { "", "" });
    d["name"] = hit[0];
    d["kind"] = hit[1];
    var focusName = Within(() => {
      var f = AutomationElement.FocusedElement;
      return f == null ? "" : Clean(f.Current.Name);
    }, 1500, "");
    d["focus"] = focusName;
    return d;
  }

  // ---- input ----

  static INPUT Mouse(uint flags, uint data) { var i = new INPUT { type = 0 }; i.u.mi = new MOUSEINPUT { dwFlags = flags, mouseData = data }; return i; }
  static INPUT KeyIn(ushort vk, bool up) {
    var i = new INPUT { type = 1 };
    uint flags = (up ? 2u : 0u) | (Extended.Contains(vk) ? 1u : 0u);
    i.u.ki = new KEYBDINPUT { wVk = vk, wScan = (ushort)MapVirtualKey(vk, 0), dwFlags = flags };
    return i;
  }
  static INPUT Unicode(char c, bool up) { var i = new INPUT { type = 1 }; i.u.ki = new KEYBDINPUT { wVk = 0, wScan = c, dwFlags = 4u | (up ? 2u : 0u) }; return i; }
  static void Send(params INPUT[] inputs) { SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))); }
  static void SendKeys(ushort[] vks) {
    var list = new List<INPUT>();
    foreach (var v in vks) list.Add(KeyIn(v, false));
    for (int i = vks.Length - 1; i >= 0; i--) list.Add(KeyIn(vks[i], true));
    Send(list.ToArray());
  }

  static string PointGuard(int x, int y) {
    var h = Root(WindowFromPoint(new POINT { X = x, Y = y }));
    if (h == IntPtr.Zero) return null;
    uint pid = PidOf(h);
    if (ForbidPids.Contains(pid)) return "jarbas_window";
    var proc = ProcName(pid);
    if (proc.Length == 0 || BlockPointerProcs.Contains(proc)) return "blocked_app:" + proc;
    return null;
  }

  static string KeyboardGuard() {
    var h = Root(GetForegroundWindow());
    if (h == IntPtr.Zero) return "blocked_app:";
    uint pid = PidOf(h);
    if (ForbidPids.Contains(pid)) return "jarbas_window";
    var proc = ProcName(pid);
    if (proc.Length == 0 || BlockTypeProcs.Contains(proc)) return "blocked_app:" + proc;
    return null;
  }

  static Dictionary<string, object> Click(Dictionary<string, object> r) {
    int x = I(r, "x", 0), y = I(r, "y", 0);
    var g = PointGuard(x, y);
    if (g != null) return Err(g);
    bool right = B(r, "right");
    int times = B(r, "double") ? 2 : 1;
    SetCursorPos(x, y);
    Thread.Sleep(40);
    for (int i = 0; i < times; i++) {
      Send(Mouse(right ? 0x0008u : 0x0002u, 0), Mouse(right ? 0x0010u : 0x0004u, 0));
      if (i + 1 < times) Thread.Sleep(60);
    }
    return Ok();
  }

  static Dictionary<string, object> Scroll(Dictionary<string, object> r) {
    int x = I(r, "x", 0), y = I(r, "y", 0);
    var g = PointGuard(x, y);
    if (g != null) return Err(g);
    SetCursorPos(x, y);
    Thread.Sleep(30);
    int wheel = I(r, "wheel", 0), hwheel = I(r, "hwheel", 0);
    if (wheel != 0) Send(Mouse(0x0800u, unchecked((uint)wheel)));
    if (hwheel != 0) Send(Mouse(0x01000u, unchecked((uint)hwheel)));
    return Ok();
  }

  static Dictionary<string, object> TypeText(string text) {
    var g = KeyboardGuard();
    if (g != null) return Err(g);
    IntPtr start = Root(GetForegroundWindow());
    int n = 0;
    foreach (char c in text) {
      // every few characters: still the same window in front, still allowed (the user or a program may switch it)
      if (++n % 12 == 0) {
        if (Root(GetForegroundWindow()) != start) return Err("focus_changed");
        g = KeyboardGuard();
        if (g != null) return Err(g);
      }
      if (c == '\r') continue;
      if (c == '\n') SendKeys(new ushort[] { 0x10, 0x0D }); // Shift+Enter: a new line that sends nothing in chat apps
      else if (c == '\t') SendKeys(new ushort[] { 0x09 });
      else Send(Unicode(c, false), Unicode(c, true));
      Thread.Sleep(3);
    }
    return Ok();
  }

  static Dictionary<string, object> Key(Dictionary<string, object> r) {
    if (!B(r, "media")) {
      var g = KeyboardGuard();
      if (g != null) return Err(g);
    }
    var raw = (System.Collections.ArrayList)r["vks"];
    var vks = new ushort[raw.Count];
    for (int i = 0; i < raw.Count; i++) vks[i] = Convert.ToUInt16(raw[i]);
    int times = Math.Max(1, Math.Min(10, I(r, "times", 1)));
    for (int i = 0; i < times; i++) {
      if (i > 0 && !B(r, "media")) { var g2 = KeyboardGuard(); if (g2 != null) return Err(g2); }
      SendKeys(vks);
      Thread.Sleep(40);
    }
    return Ok();
  }
}
`;

/**
 * The PowerShell host, passed as -EncodedCommand (never a file another program could swap): reads the class file ONCE,
 * compiles it only when its SHA-256 is the one main wrote (`sha256`, hex), and hands it stdin/stdout. `csPath` is a
 * path main built (userData); single quotes are doubled for the PowerShell literal.
 */
export function helperPs1(csPath: string, sha256: string): string {
  const lit = csPath.replace(/'/g, "''");
  return [
    "$ErrorActionPreference = 'Stop'",
    `$bytes = [System.IO.File]::ReadAllBytes('${lit}')`,
    '$hash = -join ([System.Security.Cryptography.SHA256]::Create().ComputeHash($bytes) | ForEach-Object { $_.ToString(\'x2\') })',
    `if ($hash -ne '${sha256}') { exit 3 }`,
    '$src = [System.Text.Encoding]::UTF8.GetString($bytes)',
    "Add-Type -TypeDefinition $src -ReferencedAssemblies @('System.Drawing', 'System.Web.Extensions', 'UIAutomationClient', 'UIAutomationTypes', 'WindowsBase')",
    '[JarbasPc]::Run()',
  ].join('\n');
}
