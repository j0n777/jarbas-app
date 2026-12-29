// Consolidated end-to-end smoke (Plan 3A Task 9): the whole happy path on the real app + its supervised jarbasd,
// on a temporary --data-dir (never the real %APPDATA%). The native folder picker is stubbed from the MAIN process
// (test-only), the session is a real shell (PowerShell/zsh), no test switch exists in the daemon.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/smoke.mjs [screenshotDir]
//
// Flow: register project (picker stub) -> Ctrl+N -> shell -> type `echo smoke-ok` -> minimize/restore via the island
// -> close with the red dot + confirm -> quit the app -> the daemon exited, run/daemon.json removed, no PID left.
// Needs a display; not part of `pnpm test`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { canvasWindow } from './canvas-window.mjs';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const shots = path.resolve(process.argv[2] ?? process.env.JARBAS_E2E_SHOTS ?? path.join(os.tmpdir(), 'jarbas-smoke-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const projectDir = path.join(tmp, 'smoke-proj');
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
/** Hygiene for the finally block: whatever survived is killed (tree), so a failed run never leaves processes behind. */
const forceKill = (pid) => {
  if (!alive(pid)) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
};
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
const pids = new Map(); // label -> pid
let exitCode = 0;
const app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir], cwd: repoRoot, env: { ...process.env } });
pids.set('electron-main', app.process().pid);
try {
  const page = await canvasWindow(app);
  await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  log('connected');
  const daemonInfo = JSON.parse(fs.readFileSync(runtime, 'utf8'));
  pids.set('jarbasd', daemonInfo.pid);
  check('daemon runtime file present while running', Number.isInteger(daemonInfo.pid) && alive(daemonInfo.pid), String(daemonInfo.pid));

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  // ---- register the temp project through the real dialog, native picker stubbed in main ----
  // The daemon starts with the bundled projects registered, so Nova sessão has no empty-state "Registrar projeto" button;
  // the way to register one is Menu → Trabalho → Projetos.
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Projetos' }).click();
  await waitFor(async () => (await dialog.count()) === 1, 'projects dialog');
  await waitFor(async () => (await dialog.locator('h2').innerText()) === 'Projetos', 'projects list');
  await dialog.getByRole('button', { name: 'Adicionar projeto' }).click();
  await waitFor(async () => (await dialog.locator('h2').innerText()) === 'Registrar projeto', 'register dialog');
  await app.evaluate(({ dialog: d }, folder) => {
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, projectDir);
  await dialog.getByRole('button', { name: /Escolher pasta/ }).click();
  await waitFor(async () => (await dialog.locator('.jdlg-path').count()) === 1, 'picked path');
  await dialog.getByRole('button', { name: 'Registrar' }).click();
  await waitFor(async () => (await dialog.getByText('Projeto registrado', { exact: false }).count()) === 1, 'registered');
  check('project registered via the picker', true);

  // ---- Nova sessão -> real shell ----
  await dialog.getByRole('button', { name: 'Nova sessão neste projeto' }).click();
  await waitFor(async () => (await dialog.locator('h2').innerText()) === 'Nova sessão', 'new session');
  await dialog.getByRole('radio', { name: /Shell/ }).check();
  await dialog.getByText('Mais opções').click();
  await dialog.getByLabel('Título').fill('smoke shell');
  await dialog.getByRole('button', { name: 'Criar sessão' }).click();
  await waitFor(async () => (await dialog.count()) === 0, 'dialog closes', 30_000);
  const win = page.locator('[data-window]', { hasText: 'smoke shell' });
  await waitFor(async () => (await win.locator('.jw-badge', { hasText: 'rodando' }).count()) === 1, 'shell running', 30_000);
  check('shell session spawned and running', true);
  // ---- type and see the output ----
  await win.locator('.xterm').click();
  await waitFor(async () => (await win.locator('.xterm-rows').innerText()).trim().length > 0, 'shell prompt', 30_000);
  // The shell's own pid (sessions do not expose it): printed by the shell, tracked so the end can prove it exited.
  await page.keyboard.type(process.platform === 'win32' ? "Write-Output ('smoke-pid-' + $PID)" : `printf '%s%s\\n' smoke-pid- "$$"`, { delay: 10 });
  await page.keyboard.press('Enter');
  const pidLine = await waitFor(
    async () => (await win.locator('.xterm-rows').innerText()).split('\n').find((l) => /^smoke-pid-\d+$/.test(l.trim())),
    'shell pid',
    20_000,
  ).catch(() => undefined);
  const shellPid = pidLine ? Number(pidLine.trim().slice('smoke-pid-'.length)) : NaN;
  if (Number.isInteger(shellPid)) pids.set('shell', shellPid);
  check('shell pid tracked (the end checks it exited)', Number.isInteger(shellPid) && alive(shellPid), String(shellPid));
  await page.keyboard.type('echo smoke-ok', { delay: 20 });
  await page.keyboard.press('Enter');
  await waitFor(async () => (await win.locator('.xterm-rows').innerText()).split('\n').some((l) => l.trim().startsWith('smoke-ok')), 'echo output', 30_000);
  check('typed `echo smoke-ok` and saw the output line in the window', true);

  // ---- minimize and restore via the island ----
  await win.locator('.jw-yellow').click();
  await waitFor(async () => (await page.locator('.ji-mini').count()) === 1, 'mini icon');
  check('minimize: mini icon in the island, xterm unmounted', (await win.locator('.xterm').count()) === 0);
  await page.locator('.ji-mini').click();
  await waitFor(async () => (await win.locator('.xterm-rows').count()) === 1, 'restored');
  await page.mouse.move(20, 700);
  check('restore via the island: output is still there', (await win.locator('.xterm-rows').innerText()).includes('smoke-ok'));

  // ---- second window + final screenshots (14-*) ----
  const req2 = await request(page, { type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: projectDir, title: 'second shell' } });
  const win2 = page.locator(`[data-window="${req2.result.id}"]`);
  await waitFor(async () => (await win2.locator('.jw-badge', { hasText: 'rodando' }).count()) === 1, 'second running', 30_000);
  await sleep(1500);
  await page.mouse.move(20, 700);
  await page.locator('[data-ui="island"]').hover();
  await waitFor(async () => (await page.locator('.ji-panel').count()) === 1, 'island expanded');
  await sleep(400);
  await page.screenshot({ path: path.join(shots, '14-canvas-island-dock.png') });
  await page.mouse.move(20, 700);
  await page.mouse.click(20, 700);
  await waitFor(async () => (await page.locator('.ji-panel').count()) === 0, 'island collapsed');
  await page.keyboard.press('Control+j');
  await waitFor(async () => (await page.locator('.jd-panel').count()) === 1, 'dock expanded');
  await sleep(400);
  await page.screenshot({ path: path.join(shots, '14-dock-expanded.png') });
  await page.keyboard.press('Control+j');
  await waitFor(async () => (await page.locator('.jd-panel').count()) === 0, 'dock collapsed');

  // ---- close each live session with the red dot + confirm ----
  for (const [w, title] of [[win2, 'second shell'], [win, 'smoke shell']]) {
    await w.locator('.jw-red').click();
    const confirm = page.locator('[data-ui="stop-confirm"]'); // portal at the app root, no longer inside the window
    await waitFor(async () => (await confirm.count()) === 1, `confirm for ${title}`);
    await confirm.getByRole('button', { name: 'Parar' }).click();
    await waitFor(async () => (await w.locator('.jw-red[aria-label="Fechar a janela"]').count()) === 1, `${title} stopped`, 30_000);
    await w.locator('.jw-red').click();
    await waitFor(async () => (await w.count()) === 0, `${title} window closed`);
  }
  check('red dot + confirm stops the session; a second click closes the window', (await page.locator('[data-window]').count()) === 0);
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  const gone = await waitFor(async () => !fs.existsSync(runtime), 'run/daemon.json removed', 20_000).catch(() => false);
  check('run/daemon.json removed after quit', !!gone);
  const dead = await waitFor(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 20_000).catch(() => false);
  const left = [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`);
  check('no tracked process left (electron, jarbasd, shell)', !!dead && pids.has('shell'), left.length ? left.join(',') : [...pids].map(([l, p]) => `${l}:${p}`).join(' '));
  for (const [, p] of pids) forceKill(p);
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
