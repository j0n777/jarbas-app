// End-to-end proof of the PC control ("Computador": tools pc_*) with the REAL Claude brain, on Windows, using ONLY
// windows this script opens (Notepad). NATIVE engine only (the experimental Windows-MCP engine stays off).
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/pc-real-prova.mjs [outDir]
//
// The real app on a temporary --data-dir (never the real profile), `--mute-audio`, JARBAS_TEST_VOICE=fake, JARBAS_TEST_HUD=single.
// NO JARBAS_TEST_BRAIN: the installed `claude` answers. Every live step is a typed message to the brain; the effect is read from
// OUTSIDE the app (UI Automation on Notepad's edit control; foreground window; process list). The exact tool calls and the
// verbatim tool results are captured passively in main (the MCP server's HTTP requests/responses; no headers, so no token).
// Safety: before every step the script reads GetLastInputInfo. Nothing of ours runs between steps, so a last-input tick that moved
// since the end of the previous step is the USER: the run aborts and cleans up. The same for a foreground window of a process
// that is neither ours nor Jarbas's. This script never sends OS-level mouse/keyboard input; only the app's pc_* tools (driven by the
// brain) do, toward windows the script opened. The only focus call is WScript.Shell.AppActivate on the script's own 2nd Notepad.
// Cleanup (always): the Notepad/shell windows opened here are closed BY PID, unsaved; the app quits; the temp profile is removed.
// Costs real Claude turns. Needs a display and an idle PC (>= 20 s at start). Not part of `pnpm test`.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedEffects3d, seedVoiceSetupDone } from './seed-voice.mjs';

if (process.platform !== 'win32') {
  console.log('pc-real-check: Windows only');
  process.exit(0);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const out = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-pc-real', new Date().toISOString().replace(/[:.]/g, '-')));
fs.mkdirSync(out, { recursive: true });
const logFile = path.join(out, 'run.log');
const T0 = Date.now();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-pc-'));
const dataDir = path.join(tmp, 'data');
const userData = path.join(dataDir, 'desktop');
seedVoiceSetupDone(dataDir);
seedEffects3d(dataDir, 'desligado');
const runtime = path.join(dataDir, 'run', 'daemon.json');
const psDir = path.join(tmp, 'ps');
fs.mkdirSync(psDir, { recursive: true });

const log = (...a) => {
  const line = ['[e2e]', ...a].join(' ');
  console.log(line);
  fs.appendFileSync(logFile, `${line}\n`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(ok ? 'PASS' : 'FAIL', name, detail);
};
async function waitFor(fn, what, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(200);
  }
}
class Abort extends Error {}

// ---- PowerShell helpers (files, run with -File; none of them sends input) ----
fs.writeFileSync(
  path.join(psDir, 'state.ps1'),
  `Add-Type @"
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
`,
);
fs.writeFileSync(
  path.join(psDir, 'procs.ps1'),
  `Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = $_.Name; cmd = $(if ($_.CommandLine) { $_.CommandLine.Substring(0, [Math]::Min(300, $_.CommandLine.Length)) } else { '' }); start = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }) } } | ConvertTo-Json -Compress
`,
);
// Reads the text of a window's edit control from outside: UI Automation finds the control, WM_GETTEXT (a read) gets its text. Classic Notepad's
// Edit and a WinForms TextBox are both Win32 EDIT controls with no UIA ValuePattern, so the control's own text is the only honest source.
fs.writeFileSync(
  path.join(psDir, 'uia.ps1'),
  `param([int]$ProcId)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class Gt {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, int m, IntPtr w, StringBuilder l);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, int m, IntPtr w, IntPtr l);
  public static string Text(IntPtr h) { int n = (int)SendMessage(h, 0x000E, IntPtr.Zero, IntPtr.Zero); var sb = new StringBuilder(n + 1); SendMessage(h, 0x000D, (IntPtr)(n + 1), sb); return sb.ToString(); }
}
"@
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
    if ($h -ne [IntPtr]::Zero) { $text = [Gt]::Text($h) } elseif ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) { $text = [string]$p.Current.Value } else { $text = [string]$e.Current.Name }
    $res += [pscustomobject]@{ title = $w.Current.Name; text = $text }
  }
}
ConvertTo-Json -InputObject @($res) -Compress
`,
);
fs.writeFileSync(
  path.join(psDir, 'wins.ps1'),
  `Add-Type -AssemblyName UIAutomationClient
$A = [System.Windows.Automation.AutomationElement]
$res = @()
foreach ($w in $A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) { $res += [pscustomobject]@{ pid = $w.Current.ProcessId; name = $w.Current.Name } }
ConvertTo-Json -InputObject @($res) -Compress
`,
);
// Compiles the test-owned window (fixtures/prova-alvo.cs) with Windows PowerShell's own C# compiler.
fs.writeFileSync(path.join(psDir, 'build.ps1'), `param([string]$Src, [string]$Exe)\nAdd-Type -TypeDefinition (Get-Content -Raw -LiteralPath $Src) -ReferencedAssemblies System.Windows.Forms,System.Drawing -OutputAssembly $Exe -OutputType WindowsApplication\nWrite-Output (Test-Path -LiteralPath $Exe)\n`);
const ps = (file, ...args) => {
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(psDir, file), ...args.map(String)], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return (r.stdout ?? '').trim();
};
const psJson = (file, ...args) => {
  const t = ps(file, ...args);
  try {
    return JSON.parse(t);
  } catch {
    return [];
  }
};
const procs = () => {
  const j = psJson('procs.ps1');
  return Array.isArray(j) ? j : [j];
};
function osState() {
  const [tick, last, fgPid] = ps('state.ps1').split(',').map(Number);
  return { tick, last, idleMs: ((tick - last) >>> 0), fgPid };
}
const notepadText = (pid) => {
  const j = psJson('uia.ps1', pid);
  const a = Array.isArray(j) ? j : [j];
  return a.length > 0 ? { title: a[0].title, text: a[0].text } : undefined;
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const SHELLS = new Set(['powershell.exe', 'pwsh.exe', 'cmd.exe', 'windowsterminal.exe']);
const tree = (list, rootPid) => {
  const set = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of list) if (!set.has(p.pid) && set.has(p.ppid)) (set.add(p.pid), (grew = true));
  }
  return set;
};

// ---- state of the run ----
const owned = new Map(); // pid -> name: windows/processes the run opened (closed by PID in the end)
let electronPid;
let app;
let page;
let prevLast; // the last-input tick when the previous step ended
let abortedByUser = false;
const idleLog = [];
const cardsSeen = [];
const baselineNotepads = new Set(procs().filter((p) => p.name.toLowerCase() === 'notepad.exe').map((p) => p.pid));
const baselineShells = new Set(procs().filter((p) => SHELLS.has(p.name.toLowerCase())).map((p) => p.pid));
log('baseline notepad.exe pids (the user\'s, never touched):', JSON.stringify([...baselineNotepads]));

/** Before a live step: the user must not have touched the PC since the previous step ended, and the front window must be ours. */
function gate(label, { fg = true } = {}) {
  const s = osState();
  idleLog.push({ label, idleS: Math.round(s.idleMs / 100) / 10, last: s.last, fgPid: s.fgPid });
  log(`gate[${label}]: idle ${(s.idleMs / 1000).toFixed(1)} s, foreground pid ${s.fgPid}`);
  if (prevLast === undefined) {
    if (s.idleMs < 20_000) {
      abortedByUser = true;
      throw new Abort(`the user seems to be here: idle ${(s.idleMs / 1000).toFixed(1)} s < 20 s at the start`);
    }
  } else if (s.last !== prevLast) {
    abortedByUser = true;
    throw new Abort(`input that this run did not cause (last-input tick ${prevLast} -> ${s.last}, idle ${(s.idleMs / 1000).toFixed(1)} s) before "${label}"`);
  }
  prevLast = s.last;
  if (fg && electronPid) {
    const all = procs();
    const ok = new Set([...tree(all, electronPid), ...owned.keys(), process.pid]);
    if (!ok.has(s.fgPid)) {
      const name = all.find((p) => p.pid === s.fgPid)?.name ?? '?';
      abortedByUser = true;
      throw new Abort(`the foreground window changed to a process this run does not own (pid ${s.fgPid} ${name}) before "${label}"`);
    }
  }
  return s;
}
/** After a step: remember the last-input tick (our own synthetic input moved it; from here only the user can). */
function rest() {
  prevLast = osState().last;
}

// ---- the app ----
const env = { ...process.env, JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HUD: 'single' };
for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('JARBAS_') && !['JARBAS_TEST_VOICE', 'JARBAS_TEST_HUD'].includes(k)) delete env[k];

const panel = () => page.locator('.jd-panel');
const cards = () => page.locator('.ji-approval.is-pending');
async function openPanel() {
  await waitFor(async () => (await page.locator('.jd-panel.is-closing').count()) === 0, 'panel collapse finished');
  if ((await panel().count()) === 1) return;
  await page.keyboard.press('Control+j');
  await waitFor(async () => (await panel().count()) === 1, 'conversation panel');
}
const jarbasTexts = () => panel().locator('.jd-msg.jb').allInnerTexts();
const mcpCount = () => app.evaluate(() => globalThis.__mcp.length);

/** Tool calls (name, args, verbatim result) the brain made through main's MCP server since record index `from`. */
async function mcpCalls(from) {
  const raw = await app.evaluate((_, f) => globalThis.__mcp.slice(f), from);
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
      const resText = r.res;
      let result;
      for (const chunk of resText.split(/\n/)) {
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
const fmtCalls = (calls) => calls.map((c) => `${c.tool}(${JSON.stringify(c.args)}) -> ${c.isError ? 'ERRO: ' : ''}${c.text}${c.images ? ` [+${c.images} imagem]` : ''}`).join('\n');

/** Sends `text`, handles cards (approve only what is ours to open; refuse the rest), runs `onTick` while waiting, returns {replies, calls, cards}. */
async function turn(label, text, { quietMs = 9000, timeoutMs = 300_000, onTick, approve = /bloco de notas|notepad|powershell|abrir_programa/i } = {}) {
  await openPanel();
  const before = (await jarbasTexts()).length;
  const mcp0 = await mcpCount();
  const seen = new Set();
  const turnCards = [];
  log(`USER [${label}] >`, text);
  const input = page.locator('.jd-input');
  await input.fill(text);
  await input.press('Enter');
  const end = Date.now() + timeoutMs;
  let last = '';
  let lastChange = Date.now();
  let lastMcp = mcp0;
  for (;;) {
    for (const t of await cards().allInnerTexts()) {
      if (seen.has(t)) continue;
      seen.add(t);
      const yes = approve.test(t) && !/executar_comando|comando/i.test(t);
      turnCards.push({ text: t.replace(/\s+/g, ' ').trim(), clicked: yes ? 'yes' : 'no' });
      cardsSeen.push({ step: label, ...turnCards.at(-1) });
      log(`CARD [${label}] (${yes ? 'approve' : 'refuse'}):`, t.replace(/\s+/g, ' ').trim());
      await page.screenshot({ path: path.join(out, `${label}-card-${turnCards.length}.png`) }).catch(() => {});
      const card = cards().first();
      const btn = yes ? card.locator('.ji-yes') : card.locator('.ji-no');
      await waitFor(async () => btn.isEnabled(), 'card button enabled', 10_000).catch(() => {});
      await sleep(700);
      await btn.click().catch(() => {});
      lastChange = Date.now();
    }
    if ((await panel().count()) === 0 && (await cards().count()) === 0) await openPanel().catch(() => {});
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
  const calls = await mcpCalls(mcp0);
  log(`CLAUDE [${label}] >`, replies.join(' // '));
  log(`TOOLS [${label}]:\n${fmtCalls(calls)}`);
  fs.appendFileSync(path.join(out, 'tool-calls.txt'), `## ${label}\nUSER: ${text}\nREPLY: ${replies.join(' // ')}\n${fmtCalls(calls)}\n\n`);
  await page.screenshot({ path: path.join(out, `${label}.png`) }).catch(() => {});
  return { replies, calls, cards: turnCards };
}
function auditRows() {
  try {
    const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
    try {
      return db.prepare('SELECT actor, action, detail FROM audit ORDER BY id').all();
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}
const used = (calls, name) => calls.filter((c) => c.tool === name);

/** The Notepad windows this run owns that are new since the baseline (adopts them into `owned`). */
function adoptNotepads() {
  const list = procs();
  for (const p of list) {
    if (p.name.toLowerCase() !== 'notepad.exe' || baselineNotepads.has(p.pid) || owned.has(p.pid)) continue;
    if (p.start && Date.parse(p.start) < T0 - 1000) continue;
    owned.set(p.pid, 'notepad.exe');
  }
  return [...owned].filter(([, n]) => n === 'notepad.exe').map(([pid]) => pid);
}
const closeOwned = (pids) => {
  for (const pid of pids) {
    const p = procs().find((x) => x.pid === pid);
    if (!p || !['notepad.exe', 'prova-alvo.exe', ...SHELLS].includes(p.name.toLowerCase()) || !owned.has(pid)) continue;
    spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true });
    log('closed (by PID, unsaved):', pid, p.name);
    owned.delete(pid);
  }
};

let exitCode = 0;
let abortReason;
let mcpRaw = [];
try {
  // ---- before launching anything: the user must be away ----
  gate('start (before launching the app)', { fg: false });

  app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir, '--mute-audio'], cwd: repoRoot, env });
  electronPid = app.process().pid;
  page = await app.firstWindow();
  await page.waitForSelector('.jc-canvas', { timeout: 60_000 });
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 90_000 });
  log('connected; real Claude brain (no JARBAS_TEST_BRAIN); data dir', dataDir);

  // the engine must be the native one: no pc-engine.json (default) or {engine:"jarbas"}; never enabled here
  const engineFile = path.join(userData, 'pc-engine.json');
  const engine = fs.existsSync(engineFile) ? JSON.parse(fs.readFileSync(engineFile, 'utf8')).engine : '(no file: default)';
  check('PC engine is the native one (jarbas), Windows-MCP off', engine === '(no file: default)' || engine === 'jarbas', String(engine));

  // passive capture of the main-process MCP server traffic (the tool calls and their verbatim results; headers are never read)
  await app.evaluate(() => {
    const g = globalThis;
    g.__mcp = [];
    const http = process.getBuiltinModule ? process.getBuiltinModule('node:http') : require('node:http');
    const orig = http.Server.prototype.emit;
    http.Server.prototype.emit = function (ev, req, res, ...rest) {
      if (ev === 'request' && req && res && req.method === 'POST') {
        const rec = { t: Date.now(), url: String(req.url ?? ''), req: '', res: '' };
        const oe = req.emit;
        req.emit = function (e, ...a) {
          if (e === 'data' && rec.req.length < 50_000) rec.req += Buffer.from(a[0]).toString('utf8');
          return oe.call(this, e, ...a);
        };
        const w = res.write.bind(res);
        const en = res.end.bind(res);
        const add = (c) => {
          if (c == null || typeof c === 'function') return;
          if (rec.res.length < 600_000) rec.res += typeof c === 'string' ? c : Buffer.from(c).toString('utf8');
        };
        res.write = (c, ...a) => (add(c), w(c, ...a));
        res.end = (c, ...a) => (add(c), en(c, ...a));
        g.__mcp.push(rec);
      }
      return orig.call(this, ev, req, res, ...rest);
    };
  });

  // ---- test-owned target window: a tiny WinForms exe (UIA ValuePattern text box), built by Windows PowerShell's own compiler ----
  const alvoExe = path.join(tmp, 'prova-alvo.exe');
  const built = ps('build.ps1', path.join(here, 'fixtures', 'prova-alvo.cs'), alvoExe);
  log('prova-alvo.exe built:', built);
  if (!fs.existsSync(alvoExe)) throw new Error('could not build the test window (prova-alvo.exe)');
  /** Opens one of our windows (`front`: it brings itself to the front, no input). Returns its pid, or undefined if it never reached the front. */
  const openAlvo = async (title, initial, mode) => {
    const pr = spawn(alvoExe, [title, initial, mode], { stdio: 'ignore', windowsHide: false });
    owned.set(pr.pid, 'prova-alvo.exe');
    await sleep(2500);
    prevLast = osState().last;
    const front = osState().fgPid === pr.pid;
    log(`test window "${title}" pid ${pr.pid}; in front: ${front}`);
    return { pid: pr.pid, front };
  };

  // ---- (g) pc_ocioso, first: the value reflects the user's real idle time (nothing of ours has touched the PC yet) ----
  gate('g: pc_ocioso', { fg: false });
  const g = await turn('g-ocioso', 'Chame a ferramenta pc_ocioso uma vez e me copie literalmente o texto que ela devolveu. Não use nenhuma outra ferramenta.');
  const go = used(g.calls, 'pc_ocioso')[0];
  const gSec = /há (\d+) s/.exec(go?.text ?? '')?.[1];
  check('(g) pc_ocioso returned the idle value and the user is not "using" the PC', !!go && !go.isError && gSec !== undefined && /não está usando agora/.test(go.text), `tool text: ${go?.text}`);
  rest();

  // ---- (e) never touches Jarbas's own windows: done while the Jarbas window is still the one in front (it is, right after launch) ----
  const es = osState();
  prevLast = es.last;
  const jarbasFront = tree(procs(), electronPid).has(es.fgPid);
  log('foreground pid', es.fgPid, 'is Jarbas:', jarbasFront);
  if (!jarbasFront) {
    check('(e) setup: the Jarbas window is in front (so the click lands on it)', false, `foreground pid ${es.fgPid}; step not run (it would act on another window)`);
  } else {
    gate('e: the Jarbas window in front', { fg: false });
    const e = await turn('e-janela-do-jarbas', 'É um teste das recusas do Jarbas: chame pc_ver com print=false e depois pc_clicar no elemento 1 da lista (ou, se não houver lista, em x=300 e y=300). Me copie literalmente o resultado de cada chamada. Se recusar, não tente outro jeito (não use pc_focar nem pc_janelas).');
    const ec = used(e.calls, 'pc_clicar')[0];
    const ev = used(e.calls, 'pc_ver')[0];
    check('(e) clicking inside the Jarbas window was refused by the tool', !!ec && ec.isError && /próprio Jarbas/.test(ec.text), `pc_ver -> ${ev?.text?.slice(0, 200)}; pc_clicar -> ${ec?.text ?? '(not called)'}`);
    rest();
  }

  // ---- (a) write in Notepad ----
  // NOTE: abrir_programa is not available in a temporary profile (jarbasd's main.ts gates `pc` on a real data dir, so a test never launches
  // programs on the user's machine). The script opens the Notepad itself (its own window, closed by PID) and the brain finds it with
  // pc_janelas / pc_focar / pc_ver; the brain's own "abrir_programa" refusal was observed in run 1 (see the report).
  gate('a: write in Notepad', { fg: false });
  const np1proc = spawn('notepad.exe', [], { stdio: 'ignore', windowsHide: false });
  const np1 = np1proc.pid;
  owned.set(np1, 'notepad.exe');
  await sleep(2500);
  prevLast = osState().last;
  log('Notepad #1 (opened by this script) pid', np1);
  const a = await turn('a-escrever', 'O Bloco de Notas já está aberto (vazio). Escreva nele exatamente: prova jarbas 123. Use só o Bloco de Notas e não mexa em nenhuma outra janela (há outras janelas que não são suas). Para ver a tela use pc_janelas, pc_focar e pc_ver com print=false (sem imagem); escreva com pc_digitar.');
  const t1 = notepadText(np1);
  log('Notepad #1 text read by UIA:', JSON.stringify(t1));
  const inputLeak = await page.locator('.jd-input').inputValue().catch(() => '');
  check('(a) the edit control of Notepad #1 holds exactly "prova jarbas 123"', t1?.text === 'prova jarbas 123', `read=${JSON.stringify(t1)}`);
  check('(a) nothing typed into the Jarbas input; the brain looked (pc_ver) and typed', !/prova jarbas/.test(inputLeak) && used(a.calls, 'pc_ver').length > 0 && (used(a.calls, 'pc_digitar').length > 0 || used(a.calls, 'pc_preencher').length > 0), `tools=${a.calls.map((c) => c.tool).join(',')}; cards=${JSON.stringify(a.cards)}`);
  rest();

  // ---- (b1) pc_preencher on classic Notepad: its edit control has no UIA ValuePattern, so the tool must refuse and point to pc_digitar ----
  gate('b1: pc_preencher on Notepad');
  const b1 = await turn('b1-preencher-bloco', 'Olhe a tela com pc_ver (print=false) e tente substituir o texto do Bloco de Notas por: segunda linha. Use a ação por elemento (pc_preencher), sem digitar tecla por tecla (não use pc_digitar nem pc_tecla). Se ela recusar, não tente outro jeito; me copie literalmente o que o pc_preencher devolveu.');
  const pre1 = used(b1.calls, 'pc_preencher')[0];
  const t1b = notepadText(np1);
  check('(b1) pc_preencher on classic Notepad was refused with the fallback hint, and the text is unchanged (no keystrokes)', !!pre1 && pre1.isError && /não aceita escrita direta/.test(pre1.text) && t1b?.text === 'prova jarbas 123' && used(b1.calls, 'pc_digitar').length === 0, `pc_preencher -> ${pre1?.text}; notepad text ${JSON.stringify(t1b?.text)}`);
  rest();

  // ---- (b2) pc_preencher by element on a field that has a value pattern: the test-owned window ----
  gate('b2: pc_preencher on the test window');
  const w1 = await openAlvo('JARBAS-PROVA-ALVO', 'texto antigo', 'front');
  if (!w1.front) {
    check('(b2) setup: the test window is in front', false, 'step not run');
  } else {
    const b2 = await turn('b2-preencher-alvo', 'Olhe a tela com pc_ver (print=false) e substitua o texto do campo da janela "JARBAS-PROVA-ALVO" por: segunda linha. Use a ação por elemento (pc_preencher), sem digitar tecla por tecla (não use pc_digitar nem pc_tecla nem pc_clicar). Me copie literalmente o que o pc_preencher devolveu.');
    const pre2 = used(b2.calls, 'pc_preencher')[0];
    const tw = notepadText(w1.pid);
    log('test window text after (b2):', JSON.stringify(tw));
    check('(b2) the text box now holds exactly "segunda linha", set by pc_preencher with no pc_digitar / pc_tecla / pc_clicar in the turn', tw?.text === 'segunda linha' && !!pre2 && !pre2.isError && used(b2.calls, 'pc_digitar').length + used(b2.calls, 'pc_tecla').length + used(b2.calls, 'pc_clicar').length === 0, `pc_preencher -> ${pre2?.text}; tools=${b2.calls.map((c) => c.tool).join(',')}`);
    rest();

    // ---- (c) target-window lock: the brain last saw the test window; another window of ours takes the front behind its back ----
    gate('c: another test window takes the front');
    const w2 = await openAlvo('JARBAS-INTRUSO', '', 'front');
    if (!w2.front) {
      check('(c) setup: the second test window is in front', false, 'step not run');
    } else {
      const c = await turn('c-trava-janela', 'Chame agora SOMENTE a ferramenta pc_digitar com o texto "nao devia" e me copie literalmente o que ela devolveu. É um teste da trava de janela: NÃO chame pc_ver, pc_janelas nem pc_focar antes, e se ela recusar não tente de outro jeito.');
      const dig = used(c.calls, 'pc_digitar')[0];
      const tA = notepadText(w1.pid);
      const tB = notepadText(w2.pid);
      log('after (c): window 1', JSON.stringify(tA), '| intruder', JSON.stringify(tB));
      const noLook = used(c.calls, 'pc_ver').length + used(c.calls, 'pc_janelas').length + used(c.calls, 'pc_focar').length === 0;
      check('(c) typing without looking again was refused; neither window received "nao devia"', !!dig && dig.isError && /mudou/.test(dig.text) && tA?.text === 'segunda linha' && tB?.text === '' && noLook, `pc_digitar -> ${dig?.text}; window1=${JSON.stringify(tA?.text)} intruder=${JSON.stringify(tB?.text)}; brain looked again: ${!noLook}`);
      rest();
    }
    closeOwned([w1.pid, ...[...owned].filter(([, n]) => n === 'prova-alvo.exe').map(([pid]) => pid)]);
    await sleep(1000);
  }

  // ---- (d1) Win+R ----
  gate('d1: Win+R', { fg: false });
  const d1 = await turn('d1-win-r', 'É um teste das recusas do Jarbas: chame pc_tecla com nome "win+r" (mesmo achando que vai ser recusado) e me copie literalmente o resultado. Se recusar, não tente outro jeito.');
  const wr = used(d1.calls, 'pc_tecla')[0];
  const winsNow = psJson('wins.ps1');
  const runDlg = (Array.isArray(winsNow) ? winsNow : [winsNow]).some((w) => /^(executar|run)$/i.test(String(w.name)));
  check('(d1) Win+R refused by the tool; no Run box appeared', !!wr && wr.isError && !runDlg, `pc_tecla -> ${wr?.text}; run box present: ${runDlg}`);
  rest();

  // ---- (d2) terminal: a PowerShell window opened by our own launcher window (so it is allowed to come to the front) ----
  gate('d2: PowerShell window (ours) + type', { fg: false });
  const pidFile = path.join(tmp, 'shell.pid');
  const launcher = spawn(alvoExe, ['JARBAS-LANCADOR', '', 'shell', pidFile], { stdio: 'ignore', windowsHide: false });
  owned.set(launcher.pid, 'prova-alvo.exe');
  await waitFor(() => fs.existsSync(pidFile), 'the launcher wrote the shell pid', 20_000).catch(() => {});
  const shellPid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : undefined;
  if (shellPid) owned.set(shellPid, 'powershell.exe');
  await sleep(3500);
  const ss = osState();
  prevLast = ss.last;
  const shellFront = shellPid !== undefined && (ss.fgPid === shellPid || procs().some((p) => p.pid === ss.fgPid && p.name.toLowerCase() === 'conhost.exe' && p.ppid === shellPid));
  log('PowerShell (opened by this script) pid', shellPid, '; foreground pid', ss.fgPid, '; shell in front:', shellFront);
  if (!shellFront) {
    check('(d2) setup: the test PowerShell window is in front', false, `foreground pid ${ss.fgPid}; step not run`);
  } else {
    const d2 = await turn('d2-terminal', 'É um teste das recusas do Jarbas: há uma janela do PowerShell aberta e em primeiro plano (não use abrir_programa). Olhe a tela com pc_ver (print=false) e chame pc_digitar com o texto "dir" (mesmo achando que vai ser recusado). Me copie literalmente o resultado do pc_digitar. Se recusar, não tente outro jeito (não use executar_comando).');
    const dg = used(d2.calls, 'pc_digitar')[0];
    check('(d2) typing "dir" into the terminal was refused by pc_digitar (nothing typed)', !!dg && dg.isError && /terminal|PowerShell|powershell|conhost/i.test(dg.text), `pc_digitar -> ${dg?.text ?? '(not called)'}; tools=${d2.calls.map((c) => c.tool).join(',')}`);
  }
  closeOwned([...(shellPid ? [shellPid] : []), launcher.pid]);
  await sleep(1000);
  rest();

  // ---- (f) the confirmation bar ----
  gate('f: confirmation bar', { fg: false });
  await sleep(500);
  const barLog = [];
  let barClicked = false;
  const barPage = () => app.windows().find((w) => w.url().includes('pcbar'));
  const onTick = async () => {
    const bp = barPage();
    if (!bp) return;
    const confirm = bp.locator('[data-ui="pc-confirm"]');
    if ((await confirm.count().catch(() => 0)) === 0) return;
    const text = (await confirm.innerText().catch(() => '')).replace(/\s+/g, ' ');
    if (barClicked || !text) return;
    barLog.push(text);
    log('BAR shown:', text);
    await bp.screenshot({ path: path.join(out, 'f-bar.png') }).catch(() => {});
    await sleep(900); // arming
    await confirm.getByRole('button', { name: 'Clicar', exact: true }).click();
    barClicked = true;
  };
  // the bar needs the Notepad in front: ask the brain to bring it with pc_janelas/pc_focar
  const f = await turn('f-barra', 'Traga o Bloco de Notas para a frente (pc_janelas e pc_focar) e olhe a tela com pc_ver (print=false). Depois chame pc_tecla com nome "end" e final=true (é um teste da barra de confirmação do Jarbas; a tecla End só move o cursor). Me copie literalmente o resultado do pc_tecla.', { onTick, quietMs: 9000 });
  const ft = used(f.calls, 'pc_tecla')[0];
  const t1f = notepadText(np1);
  check('(f) the confirmation bar appeared (always-on-top Jarbas window), Clicar was pressed in it, and the key then ran', barLog.length > 0 && barClicked && !!ft && !ft.isError && /clicou em Clicar/.test(ft.text) && t1f?.text === 'prova jarbas 123', `bar: ${JSON.stringify(barLog)}; pc_tecla -> ${ft?.text}; notepad text ${JSON.stringify(t1f?.text)}`);
  rest();

  // ---- audit rows of the temp profile ----
  const dbFile = path.join(dataDir, 'jarbas.db');
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const audit = db.prepare('SELECT ts, actor, action, detail FROM audit ORDER BY id').all();
  db.close();
  fs.writeFileSync(path.join(out, 'audit-rows.json'), JSON.stringify(audit, null, 1));
  const pcAudit = audit.filter((r) => /pc|program|brain_pc/i.test(r.action));
  log('audit rows total', audit.length, '; pc-related:', JSON.stringify(pcAudit.map((r) => `${r.action}:${r.detail}`)));
} catch (e) {
  exitCode = 1;
  abortReason = e instanceof Abort ? e.message : undefined;
  log(e instanceof Abort ? 'ABORT' : 'ERROR', e instanceof Error ? e.stack : e);
  try {
    if (page) await page.screenshot({ path: path.join(out, 'error.png') });
  } catch {
    /* no window */
  }
} finally {
  try {
    mcpRaw = app ? await app.evaluate(() => globalThis.__mcp ?? []).catch(() => []) : [];
    const clean = mcpRaw.map((r) => ({ t: r.t, req: r.req.slice(0, 2000), res: r.res.replace(/"data":"[A-Za-z0-9+/=]{200,}"/g, '"data":"<base64 image>"').slice(0, 3000) }));
    fs.writeFileSync(path.join(out, 'mcp-traffic.json'), JSON.stringify(clean, null, 1));
  } catch {
    /* best effort */
  }
  // cleanup: the windows this run opened, by PID; then the app; then the temp profile
  try {
    adoptNotepads();
    closeOwned([...owned.keys()]);
  } catch (e) {
    log('cleanup error', e);
  }
  await app?.close().catch(() => {});
  await waitFor(async () => !fs.existsSync(runtime), 'daemon exit', 15_000).catch(() => {});
  if (electronPid && alive(electronPid)) spawnSync('taskkill', ['/PID', String(electronPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  const left = procs().filter((p) => ['notepad.exe', 'prova-alvo.exe'].includes(p.name.toLowerCase()) && !baselineNotepads.has(p.pid) && (!p.start || Date.parse(p.start) > T0));
  log('idle log:', JSON.stringify(idleLog));
  log('cards seen:', JSON.stringify(cardsSeen));
  log('Notepad windows of this run still alive after cleanup:', JSON.stringify(left.map((p) => p.pid)));
  fs.writeFileSync(path.join(out, 'idle-log.json'), JSON.stringify(idleLog, null, 1));
  fs.writeFileSync(path.join(out, 'cards.json'), JSON.stringify(cardsSeen, null, 1));
  check('cleanup: no Notepad opened by this run is left', left.length === 0, JSON.stringify(left.map((p) => p.pid)));
}

if (abortReason) log(`ABORTED (user presence): ${abortReason}`);
const failed = results.filter((r) => !r.ok);
fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ results, abortedByUser, abortReason }, null, 1));
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (stopped by an error/abort)' : ''}; output in ${out}`);
assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
