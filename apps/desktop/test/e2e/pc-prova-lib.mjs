// Shared plumbing of the two LIVE proofs of the PC control with the REAL Claude brain (pc-winmcp-prova.mjs, pc-spotify-prova.mjs).
// Same ideas as pc-real-prova.mjs (kept untouched): a temp --data-dir (never the real profile), JARBAS_TEST_VOICE=fake, JARBAS_TEST_HUD=single,
// no JARBAS_TEST_BRAIN, MCP traffic captured passively in main, effects read from OUTSIDE the app, cleanup by PID.
// Extra here: (1) the idle gate (>= 120 s idle before a live step, waiting up to 60 min; input this run did not cause aborts the step),
// (2) a passive hook on child_process.spawn in main that records the stdio JSON-RPC of the Windows-MCP server (never the environment),
// (3) a watch of the foreground window during every brain turn (a window that is not ours aborts the step, the app is closed).
// This module never sends OS-level mouse/keyboard input: only the app's pc_* tools (driven by the brain) do.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedEffects3d, seedVoiceSetupDone } from './seed-voice.mjs';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const appDir = path.resolve(here, '../..');
export const repoRoot = path.resolve(appDir, '../..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class Abort extends Error {}

const IDLE_NEEDED_MS = 120_000;
const IDLE_WAIT_MAX_MS = 60 * 60_000;
export const SHELLS = new Set(['powershell.exe', 'pwsh.exe', 'cmd.exe', 'windowsterminal.exe']);

export function createProva(name) {
  const T0 = Date.now();
  const out = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), name, new Date().toISOString().replace(/[:.]/g, '-')));
  fs.mkdirSync(out, { recursive: true });
  const logFile = path.join(out, 'run.log');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `jarbas-e2e-${name}-`));
  const dataDir = path.join(tmp, 'data');
  const userData = path.join(dataDir, 'desktop');
  seedVoiceSetupDone(dataDir);
  seedEffects3d(dataDir, 'desligado');
  const runtime = path.join(dataDir, 'run', 'daemon.json');
  const psDir = path.join(tmp, 'ps');
  fs.mkdirSync(psDir, { recursive: true });

  const P = {
    T0, out, tmp, dataDir, userData, runtime, psDir, here, appDir, repoRoot,
    owned: new Map(), // pid -> name: processes the run opened (closed by PID at the end)
    allowNames: [], // extra process names the run started and may see in front (e.g. spotify.exe), with their start filter
    app: undefined, page: undefined, electronPid: undefined,
    prevLast: undefined, idleLog: [], cardsSeen: [], results: [], stderrLines: [], abortLog: [],
    baselineNotepads: new Set(), baselineShells: new Set(),
  };
  const log = (...a) => {
    const line = ['[e2e]', ...a].join(' ');
    console.log(line);
    fs.appendFileSync(logFile, `${line}\n`);
  };
  P.log = log;
  P.check = (n, ok, detail = '') => {
    P.results.push({ name: n, ok, detail });
    log(ok ? 'PASS' : 'FAIL', n, detail);
  };
  P.waitFor = async (fn, what, timeoutMs = 30_000) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timeout: ${what}`);
      await sleep(200);
    }
  };

  // ---- PowerShell helpers (files, run with -File; none of them sends input) ----
  const w = (f, s) => fs.writeFileSync(path.join(psDir, f), s);
  w('state.ps1', `Add-Type @"
using System; using System.Runtime.InteropServices;
public static class Li {
  [StructLayout(LayoutKind.Sequential)] public struct LII { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LII p);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();
  public static string Info() { var i = new LII(); i.cbSize = 8; GetLastInputInfo(ref i); uint pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid); return GetTickCount() + "," + i.dwTime + "," + pid; }
}
"@
[Li]::Info()
`);
  w('procs.ps1', `Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = $_.Name; cmd = $(if ($_.CommandLine) { $_.CommandLine.Substring(0, [Math]::Min(300, $_.CommandLine.Length)) } else { '' }); start = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }) } } | ConvertTo-Json -Compress
`);
  // Text, first visible line (EM_GETFIRSTVISIBLELINE) and physical screen rectangle of a window's edit control, read from outside (reads only).
  w('uia.ps1', `param([int]$ProcId)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class Gt {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, int m, IntPtr w, StringBuilder l);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, int m, IntPtr w, IntPtr l);
  public static string Text(IntPtr h) { int n = (int)SendMessage(h, 0x000E, IntPtr.Zero, IntPtr.Zero); var sb = new StringBuilder(n + 1); SendMessage(h, 0x000D, (IntPtr)(n + 1), sb); return sb.ToString(); }
  public static int First(IntPtr h) { return (int)SendMessage(h, 0x00CE, IntPtr.Zero, IntPtr.Zero); }
}
"@
[void][Gt]::SetProcessDPIAware()
$A = [System.Windows.Automation.AutomationElement]
$root = $A::RootElement
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $ProcId)))
$res = @()
foreach ($w in $wins) {
  $cond = New-Object System.Windows.Automation.OrCondition((New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, 'Edit')), (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)), (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)))
  $e = $w.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
  if (-not $e) { $e = $w.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, 'WindowsForms10.EDIT.app.0.34f5582_r8_ad1'))) }
  if ($e) {
    $h = [IntPtr]$e.Current.NativeWindowHandle
    $p = $null
    $first = -1
    if ($h -ne [IntPtr]::Zero) { $text = [Gt]::Text($h); $first = [Gt]::First($h) } elseif ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) { $text = [string]$p.Current.Value } else { $text = [string]$e.Current.Name }
    $r = $e.Current.BoundingRectangle
    $wr = $w.Current.BoundingRectangle
    $res += [pscustomobject]@{ title = $w.Current.Name; text = $text; first = $first; rect = @([int]$r.Left, [int]$r.Top, [int]$r.Right, [int]$r.Bottom); winRect = @([int]$wr.Left, [int]$wr.Top, [int]$wr.Right, [int]$wr.Bottom) }
  }
}
ConvertTo-Json -InputObject @($res) -Compress
`);
  w('wins.ps1', `Add-Type -AssemblyName UIAutomationClient
$A = [System.Windows.Automation.AutomationElement]
$res = @()
foreach ($w in $A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) { $res += [pscustomobject]@{ pid = $w.Current.ProcessId; name = $w.Current.Name } }
ConvertTo-Json -InputObject @($res) -Compress
`);
  w('build.ps1', `param([string]$Src, [string]$Exe)\nAdd-Type -TypeDefinition (Get-Content -Raw -LiteralPath $Src) -ReferencedAssemblies System.Windows.Forms,System.Drawing -OutputAssembly $Exe -OutputType WindowsApplication\nWrite-Output (Test-Path -LiteralPath $Exe)\n`);
  // Physical screen size and DPI of the primary display (what a pixel coordinate means on this PC).
  w('screen.ps1', `Add-Type @"
using System; using System.Runtime.InteropServices;
public static class Sc {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
}
"@
[void][Sc]::SetProcessDPIAware()
ConvertTo-Json -Compress ([pscustomobject]@{ w = [Sc]::GetSystemMetrics(0); h = [Sc]::GetSystemMetrics(1); dpi = [Sc]::GetDpiForSystem(); screens = [Sc]::GetSystemMetrics(80) })
`);
  // The Windows media session of Spotify (SMTC): playback status, title, artist. Nothing else is read (other apps' sessions are only counted).
  w('media.ps1', `Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); [void]$t.Wait(-1); $t.Result }
[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$names = @{ 0 = 'Closed'; 1 = 'Opened'; 2 = 'Changing'; 3 = 'Stopped'; 4 = 'Playing'; 5 = 'Paused' }
$all = @($mgr.GetSessions())
$sp = $null
foreach ($s in $all) {
  if ($s.SourceAppUserModelId -match 'spotify') {
    $pr = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
    $sp = [pscustomobject]@{ status = $names[[int]$s.GetPlaybackInfo().PlaybackStatus]; title = $pr.Title; artist = $pr.Artist }
  }
}
ConvertTo-Json -Compress ([pscustomobject]@{ sessions = $all.Count; spotify = $sp })
`);
  w('stopmedia.ps1', `# EMERGENCY ONLY (never part of the normal flow): pauses Spotify's media session through the Windows media API (no OS input).
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); [void]$t.Wait(-1); $t.Result }
[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
foreach ($s in @($mgr.GetSessions())) { if ($s.SourceAppUserModelId -match 'spotify') { [void](Await ($s.TryPauseAsync()) ([bool])) } }
`);

  const ps = (file, ...args) => {
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(psDir, file), ...args.map(String)], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    return (r.stdout ?? '').trim();
  };
  const psJson = (file, ...args) => {
    try {
      return JSON.parse(ps(file, ...args));
    } catch {
      return undefined;
    }
  };
  P.ps = ps;
  P.psJson = psJson;
  P.procs = () => {
    const j = psJson('procs.ps1');
    return j === undefined ? [] : Array.isArray(j) ? j : [j];
  };
  P.osState = () => {
    const [tick, last, fgPid] = ps('state.ps1').split(',').map(Number);
    return { tick, last, idleMs: (tick - last) >>> 0, fgPid };
  };
  /** Text / first visible line / physical rects of the edit control of the first window of `pid`. */
  P.editOf = (pid) => {
    const j = psJson('uia.ps1', pid);
    const a = j === undefined ? [] : Array.isArray(j) ? j : [j];
    return a.length > 0 ? a[0] : undefined;
  };
  P.screen = () => psJson('screen.ps1');
  P.media = () => psJson('media.ps1');
  P.alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === 'EPERM';
    }
  };
  P.tree = (list, rootPid) => {
    const set = new Set([rootPid]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of list) if (!set.has(p.pid) && set.has(p.ppid)) (set.add(p.pid), (grew = true));
    }
    return set;
  };
  P.baselineNotepads = new Set(P.procs().filter((p) => p.name.toLowerCase() === 'notepad.exe').map((p) => p.pid));
  P.baselineShells = new Set(P.procs().filter((p) => SHELLS.has(p.name.toLowerCase())).map((p) => p.pid));

  // ---- the idle gate ----
  let okPids = { at: 0, set: new Set() };
  /** The pids that may be in front: Jarbas's tree, the windows this run owns, the shells they launched and their conhost, allowNames started by this run. */
  const refreshOk = () => {
    const all = P.procs();
    const set = new Set([...(P.electronPid ? P.tree(all, P.electronPid) : []), ...P.owned.keys(), process.pid]);
    for (const p of all) {
      if (set.has(p.ppid) && p.name.toLowerCase() === 'conhost.exe') set.add(p.pid);
      if (P.allowNames.some((n) => p.name.toLowerCase() === n) && p.start && Date.parse(p.start) >= T0 - 1000) set.add(p.pid);
    }
    okPids = { at: Date.now(), set, all };
    return okPids;
  };
  P.fgIsOurs = (fgPid) => {
    if (Date.now() - okPids.at < 4000 && okPids.set.has(fgPid)) return true;
    return refreshOk().set.has(fgPid);
  };
  P.nameOf = (pid) => okPids.all?.find((p) => p.pid === pid)?.name ?? '?';

  /** Waits until the user has been idle >= minS seconds (polls every 5 s, up to 60 min). Records every value. */
  P.waitIdle = async (label, minS = IDLE_NEEDED_MS / 1000) => {
    const t0 = Date.now();
    let lastLog = 0;
    for (;;) {
      const s = P.osState();
      if (s.idleMs >= minS * 1000) {
        P.idleLog.push({ label, idleS: Math.round(s.idleMs / 100) / 10, waitedS: Math.round((Date.now() - t0) / 1000), last: s.last });
        log(`idle gate[${label}]: idle ${(s.idleMs / 1000).toFixed(1)} s (>= ${minS}), waited ${Math.round((Date.now() - t0) / 1000)} s`);
        P.prevLast = s.last;
        return s;
      }
      if (Date.now() - lastLog > 30_000) {
        lastLog = Date.now();
        log(`idle gate[${label}]: user active (idle ${(s.idleMs / 1000).toFixed(1)} s); waiting for ${minS} s idle (up to 60 min)...`);
      }
      if (Date.now() - t0 > IDLE_WAIT_MAX_MS) throw new Error(`idle gate[${label}]: the user never became idle for ${minS} s within 60 min`);
      await sleep(5000);
    }
  };
  /** Between steps of one run: nothing of ours runs between steps, so a moved last-input tick is the user. */
  P.gate = (label) => {
    const s = P.osState();
    P.idleLog.push({ label, idleS: Math.round(s.idleMs / 100) / 10, last: s.last, fgPid: s.fgPid });
    log(`gate[${label}]: idle ${(s.idleMs / 1000).toFixed(1)} s, foreground pid ${s.fgPid}`);
    if (P.prevLast !== undefined && s.last !== P.prevLast) throw new Abort(`input that this run did not cause (last-input tick ${P.prevLast} -> ${s.last}, idle ${(s.idleMs / 1000).toFixed(1)} s) before "${label}"`);
    P.prevLast = s.last;
    return s;
  };
  P.rest = () => {
    P.prevLast = P.osState().last;
  };
  let badFg = 0;
  /** During a brain turn: the front window must stay ours (two readings in a row, to ignore the taskbar flicker between windows). */
  P.watchFg = () => {
    const s = P.osState();
    if (P.fgIsOurs(s.fgPid) || s.fgPid === 0) {
      badFg = 0;
      return;
    }
    if (++badFg >= 2) {
      const n = P.nameOf(s.fgPid);
      throw new Abort(`the foreground window is a process this run does not own (pid ${s.fgPid} ${n}) during a live step`);
    }
  };

  /**
   * One live step with the idle rules: the first attempt waits for >= 120 s idle only when `fresh` (the previous step left
   * synthetic input behind, so a later step relies on the unchanged last-input tick instead); an Abort (the user came back) closes the
   * app and the step's windows, waits for 120 s idle again and re-runs the step (up to 3 attempts).
   */
  P.liveStep = async (label, fn, { fresh = false, cleanup } = {}) => {
    for (let attempt = 1; ; attempt++) {
      try {
        if (attempt > 1 || fresh) await P.waitIdle(`${label} (attempt ${attempt})`);
        else P.gate(label);
        await fn();
        P.rest();
        return true;
      } catch (e) {
        if (!(e instanceof Abort)) throw e;
        P.abortLog.push({ label, attempt, reason: e.message });
        log(`ABORT step "${label}" attempt ${attempt}: ${e.message}`);
        await P.closeApp();
        P.closeOwned([...P.owned.keys()]);
        try {
          cleanup?.();
        } catch {
          /* best effort */
        }
        if (attempt >= 3) {
          log(`step "${label}" gave up after 3 attempts (user kept coming back)`);
          return false;
        }
        await P.launch();
        await P.afterRelaunch?.();
      }
    }
  };

  // ---- the app ----
  const env = { ...process.env, JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HUD: 'single' };
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('JARBAS_') && !['JARBAS_TEST_VOICE', 'JARBAS_TEST_HUD'].includes(k)) delete env[k];

  P.launch = async () => {
    P.app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir, '--mute-audio'], cwd: repoRoot, env });
    P.electronPid = P.app.process().pid;
    P.app.process().stderr?.on('data', (d) => {
      for (const l of String(d).split('\n')) if (l.includes('"msg"')) P.stderrLines.push(l.trim());
    });
    P.page = await P.app.firstWindow();
    await P.page.waitForSelector('.jc-canvas', { timeout: 60_000 });
    await P.page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 90_000 });
    log('connected; real Claude brain (no JARBAS_TEST_BRAIN); data dir', dataDir);
    // passive capture of main's MCP server traffic (tool calls and verbatim results; headers are never read) and of the Windows-MCP stdio
    await P.app.evaluate(() => {
      const g = globalThis;
      g.__mcp = [];
      g.__wm = { spawned: [], inn: [], out: [] };
      const http = process.getBuiltinModule('node:http');
      const orig = http.Server.prototype.emit;
      http.Server.prototype.emit = function (ev, req, res, ...rest) {
        if (ev === 'request' && req && res && req.method === 'POST') {
          const rec = { t: Date.now(), url: String(req.url ?? ''), req: '', res: '' };
          const oe = req.emit;
          req.emit = function (e, ...a) {
            if (e === 'data' && rec.req.length < 50_000) rec.req += Buffer.from(a[0]).toString('utf8');
            return oe.call(this, e, ...a);
          };
          const wr = res.write.bind(res);
          const en = res.end.bind(res);
          const add = (c) => {
            if (c == null || typeof c === 'function') return;
            if (rec.res.length < 600_000) rec.res += typeof c === 'string' ? c : Buffer.from(c).toString('utf8');
          };
          res.write = (c, ...a) => (add(c), wr(c, ...a));
          res.end = (c, ...a) => (add(c), en(c, ...a));
          g.__mcp.push(rec);
        }
        return orig.call(this, ev, req, res, ...rest);
      };
      const cp = process.getBuiltinModule('node:child_process');
      const spawnOrig = cp.spawn;
      cp.spawn = function (cmd, args, ...rest) {
        const child = spawnOrig.call(this, cmd, args, ...rest);
        try {
          if (/uvx|windows-mcp/i.test(`${cmd} ${Array.isArray(args) ? args.join(' ') : ''}`)) {
            g.__wm.spawned.push({ t: Date.now(), cmd: String(cmd), args: Array.isArray(args) ? args : [], pid: child.pid });
            let bo = '';
            child.stdout?.on('data', (d) => {
              bo += d.toString('utf8');
              let i;
              while ((i = bo.indexOf('\n')) >= 0) {
                const line = bo.slice(0, i);
                bo = bo.slice(i + 1);
                if (g.__wm.out.length < 4000) g.__wm.out.push({ t: Date.now(), line: line.slice(0, 400_000) });
              }
            });
            const sw = child.stdin?.write?.bind(child.stdin);
            if (sw) {
              child.stdin.write = (c, ...a) => {
                if (g.__wm.inn.length < 4000) g.__wm.inn.push({ t: Date.now(), line: (typeof c === 'string' ? c : Buffer.from(c).toString('utf8')).slice(0, 20_000) });
                return sw(c, ...a);
              };
            }
          }
        } catch {
          /* hook is best effort and must never break the app */
        }
        return child;
      };
    });
  };
  P.closeApp = async () => {
    try {
      P.mcpSave();
    } catch {
      /* best effort */
    }
    await P.app?.close().catch(() => {});
    await P.waitFor(async () => !fs.existsSync(runtime), 'daemon exit', 15_000).catch(() => {});
    if (P.electronPid && P.alive(P.electronPid)) spawnSync('taskkill', ['/PID', String(P.electronPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    P.app = undefined;
    P.electronPid = undefined;
  };

  // ---- brain turns ----
  const panel = () => P.page.locator('.jd-panel');
  const cards = () => P.page.locator('.ji-approval.is-pending');
  P.openPanel = async () => {
    await P.waitFor(async () => (await P.page.locator('.jd-panel.is-closing').count()) === 0, 'panel collapse finished');
    if ((await panel().count()) === 1) return;
    await P.page.keyboard.press('Control+j');
    await P.waitFor(async () => (await panel().count()) === 1, 'conversation panel');
  };
  const jarbasTexts = () => panel().locator('.jd-msg.jb').allInnerTexts();
  const mcpCount = () => P.app.evaluate(() => globalThis.__mcp.length);
  P.mcpCount = mcpCount;
  P.mcpRaw = () => P.app.evaluate(() => globalThis.__mcp);
  P.wmRaw = () => P.app.evaluate(() => globalThis.__wm);
  /** Tool calls (name, args, verbatim result) the brain made through main's MCP server since record index `from`. */
  P.mcpCalls = async (from) => {
    const raw = await P.app.evaluate((_, f) => globalThis.__mcp.slice(f), from);
    return parseCalls(raw);
  };
  P.mcpSave = () => {
    // synchronous snapshot is not possible through Playwright; the async variant is used by finish()
  };

  /** Sends `text`, handles cards (approve only what matches `approve`; refuse the rest), runs `onTick` while waiting. */
  P.turn = async (label, text, { quietMs = 9000, timeoutMs = 300_000, onTick, approve = /bloco de notas|notepad|spotify|abrir_programa/i, noWatch = false } = {}) => {
    await P.openPanel();
    const before = (await jarbasTexts()).length;
    const mcp0 = await mcpCount();
    const seen = new Set();
    const turnCards = [];
    log(`USER [${label}] >`, text);
    const input = P.page.locator('.jd-input');
    await input.fill(text);
    await input.press('Enter');
    const end = Date.now() + timeoutMs;
    let last = '';
    let lastChange = Date.now();
    let lastMcp = mcp0;
    for (;;) {
      if (!noWatch) P.watchFg();
      for (const t of await cards().allInnerTexts()) {
        if (seen.has(t)) continue;
        seen.add(t);
        const yes = approve.test(t) && !/executar_comando|comando/i.test(t);
        turnCards.push({ text: t.replace(/\s+/g, ' ').trim(), clicked: yes ? 'yes' : 'no' });
        P.cardsSeen.push({ step: label, ...turnCards.at(-1) });
        log(`CARD [${label}] (${yes ? 'approve' : 'refuse'}):`, t.replace(/\s+/g, ' ').trim());
        await P.page.screenshot({ path: path.join(out, `${label}-card-${turnCards.length}.png`) }).catch(() => {});
        const card = cards().first();
        const btn = yes ? card.locator('.ji-yes') : card.locator('.ji-no');
        await P.waitFor(async () => btn.isEnabled(), 'card button enabled', 10_000).catch(() => {});
        await sleep(700);
        await btn.click().catch(() => {});
        lastChange = Date.now();
      }
      if ((await panel().count()) === 0 && (await cards().count()) === 0) await P.openPanel().catch(() => {});
      if (onTick) await onTick();
      const replies = (await jarbasTexts()).slice(before);
      const snap = JSON.stringify(replies);
      const n = await mcpCount();
      if (snap !== last || n !== lastMcp) {
        last = snap;
        lastMcp = n;
        lastChange = Date.now();
      }
      if (replies.length > 0 && Date.now() - lastChange > quietMs && (await cards().count()) === 0) break;
      if (Date.now() > end) throw new Error(`timeout: ${label} (last: ${last})`);
      await sleep(500);
    }
    const replies = (await jarbasTexts()).slice(before);
    const calls = await P.mcpCalls(mcp0);
    log(`CLAUDE [${label}] >`, replies.join(' // '));
    log(`TOOLS [${label}]:\n${fmtCalls(calls)}`);
    fs.appendFileSync(path.join(out, 'tool-calls.txt'), `## ${label}\nUSER: ${text}\nREPLY: ${replies.join(' // ')}\n${fmtCalls(calls)}\n\n`);
    await P.page.screenshot({ path: path.join(out, `${label}.png`) }).catch(() => {});
    return { replies, calls, cards: turnCards };
  };
  P.used = (calls, n) => calls.filter((c) => c.tool === n);

  P.auditRows = () => {
    try {
      const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
      try {
        return db.prepare('SELECT ts, actor, action, detail FROM audit ORDER BY id').all();
      } finally {
        db.close();
      }
    } catch {
      return [];
    }
  };

  // ---- owned windows ----
  P.alvoExe = undefined;
  P.buildAlvo = () => {
    const exe = path.join(tmp, 'prova-alvo.exe');
    if (!fs.existsSync(exe)) ps('build.ps1', path.join(here, 'fixtures', 'prova-alvo.cs'), exe);
    if (!fs.existsSync(exe)) throw new Error('could not build the test window (prova-alvo.exe)');
    P.alvoExe = exe;
    return exe;
  };
  P.openAlvo = async (title, initial, mode) => {
    const pr = spawn(P.alvoExe, [title, initial, mode], { stdio: 'ignore', windowsHide: false });
    P.owned.set(pr.pid, 'prova-alvo.exe');
    await sleep(2500);
    P.prevLast = P.osState().last;
    const front = P.osState().fgPid === pr.pid;
    log(`test window "${title}" pid ${pr.pid}; in front: ${front}`);
    return { pid: pr.pid, front };
  };
  P.adoptNotepads = () => {
    for (const p of P.procs()) {
      if (p.name.toLowerCase() !== 'notepad.exe' || P.baselineNotepads.has(p.pid) || P.owned.has(p.pid)) continue;
      if (p.start && Date.parse(p.start) < T0 - 1000) continue;
      P.owned.set(p.pid, 'notepad.exe');
    }
  };
  /** Closes by PID, unsaved, only processes this run registered in `owned` (and only of the expected kinds). */
  P.closeOwned = (pids, extraNames = []) => {
    const list = P.procs();
    for (const pid of pids) {
      const p = list.find((x) => x.pid === pid);
      if (!p || !['notepad.exe', 'prova-alvo.exe', ...SHELLS, ...extraNames].includes(p.name.toLowerCase()) || !P.owned.has(pid)) continue;
      spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true });
      log('closed (by PID, unsaved):', pid, p.name);
      P.owned.delete(pid);
    }
  };

  /** Final: save traffic, cleanup, results. `extra` runs between the traffic save and the cleanup. */
  P.finish = async ({ exitCode, abortReason, extraCleanup }) => {
    try {
      const mcpRaw = P.app ? await P.mcpRaw().catch(() => []) : [];
      const clean = mcpRaw.map((r) => ({ t: r.t, req: r.req.slice(0, 2000), res: r.res.replace(/"data":"[A-Za-z0-9+/=]{200,}"/g, '"data":"<base64 image>"').slice(0, 3000) }));
      fs.writeFileSync(path.join(out, 'mcp-traffic.json'), JSON.stringify(clean, null, 1));
    } catch {
      /* best effort */
    }
    try {
      await extraCleanup?.();
    } catch (e) {
      log('extra cleanup error', e instanceof Error ? e.message : e);
    }
    try {
      P.adoptNotepads();
      P.closeOwned([...P.owned.keys()]);
    } catch (e) {
      log('cleanup error', e instanceof Error ? e.message : e);
    }
    await P.closeApp();
    const left = P.procs().filter((p) => ['notepad.exe', 'prova-alvo.exe'].includes(p.name.toLowerCase()) && !P.baselineNotepads.has(p.pid) && (!p.start || Date.parse(p.start) > T0));
    log('idle log:', JSON.stringify(P.idleLog));
    log('aborts:', JSON.stringify(P.abortLog));
    log('cards seen:', JSON.stringify(P.cardsSeen));
    fs.writeFileSync(path.join(out, 'idle-log.json'), JSON.stringify({ idle: P.idleLog, aborts: P.abortLog }, null, 1));
    fs.writeFileSync(path.join(out, 'cards.json'), JSON.stringify(P.cardsSeen, null, 1));
    P.check('cleanup: no Notepad/test window opened by this run is left', left.length === 0, JSON.stringify(left.map((p) => p.pid)));
    const failed = P.results.filter((r) => !r.ok);
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ results: P.results, abortReason, aborts: P.abortLog }, null, 1));
    log(`${P.results.length - failed.length}/${P.results.length} checks passed${exitCode ? ' (stopped by an error/abort)' : ''}; output in ${out}`);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    return failed.length > 0 || exitCode ? 1 : 0;
  };
  return P;
}

export function parseCalls(raw) {
  const calls = [];
  for (const r of raw) {
    let req;
    try {
      req = JSON.parse(r.req);
    } catch {
      continue;
    }
    for (const m of Array.isArray(req) ? req : [req]) {
      if (m?.method !== 'tools/call') continue;
      let result;
      for (const chunk of r.res.split(/\n/)) {
        const t = chunk.startsWith('data:') ? chunk.slice(5).trim() : chunk.trim();
        if (!t.startsWith('{')) continue;
        try {
          const j = JSON.parse(t);
          if (j.result) result = j.result;
        } catch {
          /* partial */
        }
      }
      const texts = (result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text);
      const images = (result?.content ?? []).filter((c) => c.type === 'image').length;
      calls.push({ tool: m.params?.name, args: m.params?.arguments ?? {}, isError: result?.isError === true, text: texts.join(' | '), images, answered: result !== undefined });
    }
  }
  return calls;
}
export const fmtCalls = (calls) => calls.map((c) => `${c.tool}(${JSON.stringify(c.args)}) -> ${c.isError ? 'ERRO: ' : ''}${c.text}${c.images ? ` [+${c.images} imagem]` : ''}`).join('\n');

/** The tool names of every `tools/list` the brain's MCP client made (from the captured traffic). */
export function toolLists(raw) {
  const lists = [];
  for (const r of raw) {
    let req;
    try {
      req = JSON.parse(r.req);
    } catch {
      continue;
    }
    for (const m of Array.isArray(req) ? req : [req]) {
      if (m?.method !== 'tools/list') continue;
      for (const chunk of r.res.split(/\n/)) {
        const t = chunk.startsWith('data:') ? chunk.slice(5).trim() : chunk.trim();
        if (!t.startsWith('{')) continue;
        try {
          const j = JSON.parse(t);
          if (j.result?.tools) lists.push(j.result.tools.map((x) => x.name));
        } catch {
          /* partial */
        }
      }
    }
  }
  return lists;
}

/** Pairs the JSON-RPC requests the app wrote to Windows-MCP's stdin with the responses read from its stdout. */
export function wmExchanges(wm) {
  const parse = (l) => {
    try {
      return JSON.parse(l.line);
    } catch {
      return undefined;
    }
  };
  const reqs = wm.inn.map(parse).filter(Boolean);
  const resps = new Map();
  for (const o of wm.out) {
    const j = parse(o);
    if (j && j.id !== undefined && (j.result || j.error)) resps.set(j.id, j);
  }
  return reqs
    .filter((r) => r.method)
    .map((r) => ({ method: r.method, tool: r.params?.name, args: r.params?.arguments, res: resps.get(r.id) }));
}
export const pngSize = (b64) => {
  const b = Buffer.from(b64.slice(0, 64), 'base64');
  return b.length >= 24 && b.toString('latin1', 1, 4) === 'PNG' ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20) } : undefined;
};
