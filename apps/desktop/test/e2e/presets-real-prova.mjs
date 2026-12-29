// Real-CLI proof of the Gemini CLI and Antigravity (agy) presets: the app (main, preload, bridge, supervised jarbasd) on a
// temporary --data-dir opens one session per preset through the "Nova sessão" dialog and the REAL binaries are spawned
// (no JARBAS_TEST_AGENTS: the fake agent only replaces the claude preset anyway). Nothing is sent to the model: no prompt
// is typed, no terms are accepted, no login is made; the first screen each CLI prints is captured and the sessions are
// stopped through the window's red dot + "Parar".
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/presets-real-prova.mjs [screenshotDir]
//
// Needs a display, `gemini` and `agy` on PATH; not part of `pnpm test` (it depends on what is installed on the machine).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? process.env.JARBAS_E2E_SHOTS ?? path.join(os.tmpdir(), 'jarbas-presets-real-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-presets-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const projectDir = path.join(tmp, 'presets-proj');
fs.mkdirSync(projectDir, { recursive: true });

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(ok ? 'OK  ' : 'FAIL', name, detail);
};
async function waitFor(fn, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(100);
  }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
/** Hygiene for the finally block: only PIDs this script tracked (its own electron and daemon). */
const forceKill = (pid) => {
  if (!alive(pid)) return;
  if (win32) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
};

/** Every process (name + command line) below `rootPid`, from one PowerShell/ps snapshot. */
function descendants(rootPid) {
  let rows;
  if (win32) {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress'], {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    const all = JSON.parse(r.stdout || '[]');
    rows = (Array.isArray(all) ? all : [all]).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name ?? '', cmd: p.CommandLine ?? '' }));
  } else {
    const r = spawnSync('ps', ['-eo', 'pid=,ppid=,comm=,args='], { encoding: 'utf8' });
    rows = r.stdout.split('\n').filter(Boolean).map((l) => {
      const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      return m ? { pid: Number(m[1]), ppid: Number(m[2]), name: m[3], cmd: m[4] } : undefined;
    }).filter(Boolean);
  }
  const out = [];
  const seen = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of rows) {
      if (!seen.has(p.pid) && seen.has(p.ppid)) {
        seen.add(p.pid);
        out.push(p);
        grew = true;
      }
    }
  }
  return out;
}

const request = (page, req) =>
  page.evaluate((r) => {
    return new Promise((resolve) => {
      const id = `e2e:${Math.random().toString(36).slice(2)}`;
      const off = window.jarbas.on((m) => {
        if (m.type === 'response' && m.id === id) {
          off();
          resolve(m);
        }
      });
      window.jarbas.send({ type: 'request', id, req: r });
    });
  }, req);

const runtime = path.join(dataDir, 'run', 'daemon.json');
const pids = new Map();
let exitCode = 0;
const captured = {};
const app = await electron.launch({
  executablePath: electronPath,
  args: [appDir, '--data-dir', dataDir, '--mute-audio'],
  cwd: repoRoot,
  env: { ...process.env, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HUD: 'single' },
});
pids.set('electron-main', app.process().pid);
try {
  await app.firstWindow();
  // the canvas is found by its URL: with two displays another window (the HUD) could be the first
  const page = await waitFor(async () => app.windows().find((w) => w.url().includes('index.html')), 'canvas window', 60_000);
  await page.setViewportSize({ width: 1400, height: 900 }).catch(() => {});
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  const daemonInfo = JSON.parse(fs.readFileSync(runtime, 'utf8'));
  pids.set('jarbasd', daemonInfo.pid);
  log('connected; daemon pid', daemonInfo.pid);

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  // ---- register the temp project like the register dialog does: native picker stubbed in main, then register_project.
  // (The daemon already knows a default project, so the dialog has no "Registrar projeto" shortcut here.)
  await app.evaluate(({ dialog: d }, folder) => {
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, projectDir);
  await page.evaluate(() => new Promise((resolve) => {
    const off = window.jarbas.on((m) => {
      if (m.type === 'response' && m.id === 'e2e:pick') {
        off();
        resolve(m);
      }
    });
    window.jarbas.send({ type: 'pick-folder', id: 'e2e:pick' });
  }));
  const reg = await request(page, { type: 'register_project', root: projectDir, name: 'e2e-presets' });
  check('project registered through the daemon (picked folder)', reg.error === undefined, JSON.stringify(reg.error ?? reg.result).slice(0, 200));
  const openNewSession = async () => {
    await page.mouse.click(200, 700);
    await page.keyboard.press('Control+n');
    await waitFor(async () => (await dialog.count()) === 1 && (await dialog.locator('h2').innerText()) === 'Nova sessão', 'new session dialog');
    await waitFor(async () => (await dialog.locator('select option', { hasText: 'e2e-presets' }).count()) === 1, 'the project is listed');
    await dialog.locator('select').selectOption({ label: await dialog.locator('select option', { hasText: 'e2e-presets' }).innerText() });
  };

  const presets = [
    { id: 'gemini', label: /Gemini CLI/, title: 'real gemini', match: (p) => /gemini/i.test(p.cmd) || /^gemini/i.test(p.name) },
    { id: 'antigravity', label: /Antigravity/, title: 'real agy', match: (p) => /^agy(\.exe)?$/i.test(p.name) || /\bagy(\.exe)?\b/i.test(p.cmd) },
  ];
  for (const [i, pr] of presets.entries()) {
    await openNewSession();
    const radio = dialog.getByRole('radio', { name: pr.label });
    if (!(await radio.isVisible())) await dialog.getByText('Outros').click(); // only Claude Code and Shell show at once
    await radio.check();
    await dialog.getByText('Mais opções').click();
    await dialog.getByLabel('Título').fill(pr.title);
    await dialog.getByRole('button', { name: 'Criar sessão' }).click();
    await waitFor(async () => (await dialog.count()) === 0, `dialog closes (${pr.id})`, 30_000);
    const win = page.locator('[data-window]', { hasText: pr.title });
    await waitFor(async () => (await win.count()) === 1, `window of ${pr.id}`);
    // let the CLI print its first screen; it is read until the text has been stable for 4 s (max 45 s)
    let last = '';
    let stableSince = Date.now();
    const end = Date.now() + 45_000;
    while (Date.now() < end) {
      const t = (await win.locator('.xterm-rows').innerText().catch(() => '')).replace(/ /g, ' ');
      if (t !== last) {
        last = t;
        stableSince = Date.now();
      } else if (last.trim().length > 0 && Date.now() - stableSince > 4000) break;
      await sleep(250);
    }
    const badge = (await win.locator('.jw-badge').first().innerText().catch(() => '')).trim();
    const lines = last.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim() !== '');
    const procs = descendants(daemonInfo.pid).filter(pr.match);
    captured[pr.id] = { badge, lines, procs: procs.map((p) => `${p.name} pid=${p.pid} :: ${p.cmd.slice(0, 220)}`) };
    for (const p of procs) pids.set(`${pr.id}:${p.name}`, p.pid);
    await page.screenshot({ path: path.join(shots, `presets-${pr.id}.png`) });
    log(`--- ${pr.id}: badge="${badge}" ---`);
    for (const l of lines.slice(0, 25)) log(`    | ${l}`);
    for (const p of captured[pr.id].procs) log(`    proc: ${p}`);
    check(`${pr.id}: a descendant of jarbasd is the real CLI`, procs.length > 0, captured[pr.id].procs[0] ?? 'none');
    check(`${pr.id}: the CLI printed something in the terminal`, lines.length > 0, `${lines.length} line(s)`);
    check(`${pr.id}: the session badge says it is running while the CLI is up`, /rodando|esperando|aguardando/i.test(badge), badge);
    check(`${pr.id}: no terminal text suggests a launch failure`, !/não é reconhecido|not recognized|ENOENT|não foi possível/i.test(last), lines[0] ?? '');
  }

  // ---- stop both with the red dot + confirm (no key was ever typed into either CLI) ----
  for (const pr of presets) {
    const w = page.locator('[data-window]', { hasText: pr.title });
    await w.locator('.jw-red').click();
    // the stop confirmation is a portal dialog above the island, not inside the window
    const confirm = page.locator('[role="alertdialog"]', { hasText: 'Parar a sessão' });
    await waitFor(async () => (await confirm.count()) === 1, `confirm for ${pr.id}`);
    await confirm.getByRole('button', { name: 'Parar' }).click();
    await waitFor(async () => (await w.locator('.jw-red[aria-label="Fechar a janela"]').count()) === 1, `${pr.id} stopped`, 30_000);
    const after = (await w.locator('.jw-badge').first().innerText().catch(() => '')).trim();
    captured[pr.id].after = after;
    const gone = await waitFor(async () => descendants(daemonInfo.pid).filter(pr.match).length === 0, `${pr.id} process gone`, 20_000).catch(() => false);
    check(`${pr.id}: stopping the session ends the real CLI process`, !!gone, `badge after: ${after}`);
    await w.locator('.jw-red').click();
    await waitFor(async () => (await w.count()) === 0, `${pr.id} window closed`);
  }
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  for (const [i, w] of app.windows().entries()) {
    log('window', i, w.url());
    await w.screenshot({ path: path.join(shots, `error-${i}.png`) }).catch(() => {});
  }
} finally {
  await app.close().catch(() => {});
  const gone = await waitFor(async () => !fs.existsSync(runtime), 'run/daemon.json removed', 20_000).catch(() => false);
  check('run/daemon.json removed after quit', !!gone);
  const dead = await waitFor(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 20_000).catch(() => false);
  check('no tracked process left (electron, jarbasd, the CLIs)', !!dead, [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`).join(','));
  for (const [, p] of pids) forceKill(p);
}

fs.writeFileSync(path.join(shots, 'presets-real-capture.json'), JSON.stringify(captured, null, 2));
const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
