// End-to-end check: no terminal output lost or duplicated across a daemon crash, and backlog replay never answers
// terminal queries (Plan 3A final fixes 1 and 2). Real app + supervised jarbasd on a temporary --data-dir (never the
// real %APPDATA%), real shells.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/restart-check.mjs
//
// Flow: shell A prints a marker -> jarbasd is force-killed (its pid only) -> the supervisor restarts it and the app
// reconnects (same data dir: the new client continues from the last forwarded seq) -> shell A's window shows the marker
// once, nothing is doubled; a renderer reload still shows it (main kept the tail) -> shell B prints a second marker.
// Then a window whose output holds a cursor-position query (ESC[6n) is minimized and restored: replaying the backlog
// into the fresh xterm must not send the answer ("ESC[r;cR") as input.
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
const win32 = process.platform === 'win32';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const projectDir = path.join(tmp, 'restart-proj');
fs.mkdirSync(projectDir, { recursive: true });
const runtime = path.join(dataDir, 'run', 'daemon.json');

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
const forceKill = (pid, tree) => {
  if (!alive(pid)) return;
  if (win32) spawnSync('taskkill', ['/PID', String(pid), ...(tree ? ['/T'] : []), '/F'], { stdio: 'ignore', windowsHide: true });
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
/** A command whose output line differs from the command line itself (so the marker is counted on output only). */
const printCmd = (a, b) => (win32 ? `Write-Output ('${a}' + '${b}')` : `printf '%s%s\\n' '${a}' '${b}'`);
const pidCmd = (tag) => (win32 ? `Write-Output ('${tag}' + $PID)` : `printf '%s%s\\n' '${tag}' "$$"`);
const rows = async (w) => (await w.locator('.xterm-rows').innerText()).split('\n').map((l) => l.replace(/ /g, ' ').trimEnd());
const countLine = (lines, text) => lines.filter((l) => l.trim() === text).length;
const CPR = /\u001b\[\d+;\d+R/;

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
  const first = JSON.parse(fs.readFileSync(runtime, 'utf8'));
  pids.set('jarbasd-1', first.pid);

  // ---- project (picker stubbed in main) + shell A ----
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, projectDir);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const off = window.jarbas.on((m) => {
          if (m.type === 'response' && m.id === 'e2e:pick') {
            off();
            resolve(m);
          }
        });
        window.jarbas.send({ type: 'pick-folder', id: 'e2e:pick' });
      }),
  );
  const reg = await request(page, { type: 'register_project', root: projectDir, name: 'restart' });
  check('project registered', reg.ok === true, JSON.stringify(reg).slice(0, 160));
  const spawnShell = async (title) => {
    const r = await request(page, { type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: projectDir, title } });
    if (!r.ok) throw new Error(`spawn ${title}: ${r.error}`);
    const w = page.locator(`[data-window="${r.result.id}"]`);
    await waitFor(async () => (await w.locator('.jw-badge', { hasText: 'rodando' }).count()) === 1, `${title} running`, 30_000);
    await waitFor(async () => (await w.locator('.xterm-rows').innerText()).trim().length > 0, `${title} prompt`, 30_000);
    return { id: r.result.id, w };
  };
  /** Types a line into a session through send_keys (the same request the terminal sends). */
  const typeLine = (id, line) => request(page, { type: 'send_keys', sessionId: id, data: `${line}\r` });
  const trackShellPid = async (id, w, label) => {
    const tag = `pid-${label}-`;
    await typeLine(id, pidCmd(tag));
    const line = await waitFor(async () => (await rows(w)).find((l) => new RegExp(`^${tag}\\d+$`).test(l.trim())), `${label} pid`, 20_000);
    const pid = Number(line.trim().slice(tag.length));
    pids.set(label, pid);
    return pid;
  };

  const a = await spawnShell('shell A');
  const pidA = await trackShellPid(a.id, a.w, 'shell-A');
  check('shell A pid tracked', Number.isInteger(pidA) && alive(pidA), String(pidA));
  await typeLine(a.id, printCmd('marker-', 'A1'));
  await waitFor(async () => countLine(await rows(a.w), 'marker-A1') === 1, 'marker A1');
  const beforeA = await rows(a.w);
  check('marker A1 printed once before the crash', countLine(beforeA, 'marker-A1') === 1);

  // ---- kill jarbasd (its pid only), wait for the supervisor's restart and the reconnection ----
  forceKill(first.pid, false);
  await waitFor(async () => !alive(first.pid), 'jarbasd killed', 10_000);
  log('jarbasd killed', first.pid);
  const second = await waitFor(
    async () => {
      try {
        const r = JSON.parse(fs.readFileSync(runtime, 'utf8'));
        return r.pid !== first.pid && alive(r.pid) ? r : undefined;
      } catch {
        return undefined;
      }
    },
    'new daemon',
    60_000,
  );
  pids.set('jarbasd-2', second.pid);
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  check('the app reconnected to the restarted daemon', true, `${first.pid} -> ${second.pid}`);
  // the old session cannot be resumed: its new status arrives through the replay / re-list
  await waitFor(async () => (await a.w.locator('.jw-badge', { hasText: 'rodando' }).count()) === 0, 'shell A no longer running', 30_000);
  await sleep(1000);
  const afterA = await rows(a.w);
  check('marker A1 still visible exactly once after the restart', countLine(afterA, 'marker-A1') === 1, String(countLine(afterA, 'marker-A1')));
  const prefix = beforeA.filter((l) => l.trim().length > 0);
  const afterNonEmpty = afterA.filter((l) => l.trim().length > 0);
  check(
    'no line of shell A was duplicated by the replay',
    prefix.every((l) => afterNonEmpty.filter((x) => x === l).length === prefix.filter((x) => x === l).length),
    `${prefix.length} lines before, ${afterNonEmpty.length} after`,
  );

  // ---- reload the renderer: main's tail (kept across the restart) brings shell A's output back ----
  await page.reload();
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  const aAgain = page.locator(`[data-window="${a.id}"]`);
  await waitFor(async () => (await aAgain.locator('.xterm-rows').count()) === 1, 'shell A window after reload', 20_000);
  await waitFor(async () => countLine(await rows(aAgain), 'marker-A1') >= 1, 'marker A1 after reload', 10_000).catch(() => {});
  const reloadedA = await rows(aAgain);
  check('after a renderer reload, marker A1 is shown once (tail kept across the restart)', countLine(reloadedA, 'marker-A1') === 1, String(countLine(reloadedA, 'marker-A1')));

  // ---- shell B on the restarted daemon ----
  const b = await spawnShell('shell B');
  const pidB = await trackShellPid(b.id, b.w, 'shell-B');
  check('shell B pid tracked', Number.isInteger(pidB) && alive(pidB), String(pidB));
  await typeLine(b.id, printCmd('marker-', 'B1'));
  await waitFor(async () => countLine(await rows(b.w), 'marker-B1') === 1, 'marker B1');
  check('marker B1 printed once on the restarted daemon', countLine(await rows(b.w), 'marker-B1') === 1);
  check('marker A1 only in shell A', countLine(await rows(b.w), 'marker-A1') === 0 && countLine(await rows(aAgain), 'marker-A1') === 1);

  // ---- backlog replay must not answer terminal queries ----
  // On Windows, conhost answers a shell's ESC[6n itself, so a real shell cannot put a query in front of xterm. The
  // output of a stand-in running session is injected on the real main→renderer channel instead (validated by the
  // preload like any daemon push), and every message the renderer sends back is recorded in main.
  await app.evaluate(({ ipcMain }) => {
    globalThis.__e2eSent = [];
    ipcMain.on('jarbas:r2m', (_e, raw) => globalThis.__e2eSent.push(raw));
  });
  const pushToRenderer = (msg) =>
    app.evaluate(({ BrowserWindow }, m) => {
      BrowserWindow.getAllWindows()[0].webContents.send('jarbas:m2r', { type: 'push', msg: m });
    }, msg);
  const sentKeys = () =>
    app.evaluate(() =>
      globalThis.__e2eSent.filter((m) => m?.type === 'request' && m.req?.type === 'send_keys' && m.req.sessionId === 'e2e-query').map((m) => m.req.data),
    );
  const answers = async () => (await sentKeys()).filter((d) => CPR.test(d));
  const listed = await request(page, { type: 'list_sessions' });
  const template = listed.result.find((x) => x.id === b.id);
  await pushToRenderer({ type: 'session_update', session: { ...template, id: 'e2e-query', title: 'query probe', status: 'running' } });
  const q = page.locator('[data-window="e2e-query"]');
  await waitFor(async () => (await q.locator('.xterm-rows').count()) === 1, 'probe window');
  await pushToRenderer({ type: 'event', stored: { seq: 1, sessionId: 'e2e-query', ts: Date.now(), event: { type: 'output', stream: 'stdout', text: 'probe> \u001b[6n' } } });
  await waitFor(async () => (await answers()).length === 1, 'live query answered', 5000).catch(() => {});
  check('a live query (the program running now asked) is answered by xterm', (await answers()).length === 1, JSON.stringify(await answers()));
  await q.locator('.jw-yellow').click();
  await waitFor(async () => (await q.locator('.xterm').count()) === 0, 'probe minimized');
  await page.locator('.ji-mini[aria-label="Restaurar query probe"]').click();
  await waitFor(async () => (await q.locator('.xterm-rows').count()) === 1, 'probe restored');
  await waitFor(async () => (await rows(q)).some((l) => l.includes('probe>')), 'backlog replayed', 5000);
  await sleep(1500);
  check('restoring a window never answers a terminal query found in its backlog', (await answers()).length === 1, JSON.stringify(await answers()));
  // typing after the replay still works
  await q.locator('.xterm').click();
  await page.keyboard.type('z');
  await waitFor(async () => (await sentKeys()).includes('z'), 'typed key sent', 5000).catch(() => {});
  check('after the replay, typing reaches the session', (await sentKeys()).includes('z'));
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  await waitFor(async () => !fs.existsSync(runtime), 'run/daemon.json removed', 20_000).catch(() => false);
  const dead = await waitFor(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 20_000).catch(() => false);
  const left = [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`);
  check('no tracked process left (electron, both daemons, shells)', !!dead, left.join(',') || [...pids].map(([l, p]) => `${l}:${p}`).join(' '));
  for (const [, p] of pids) forceKill(p, true); // hygiene: never leave anything behind, even after a failure
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}`);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
