// End-to-end check of island mode ("recolhido"): every window is put away and a small pill stays at the top of the
// screen; it grows for the voice, a routine and a permission card, and "Abrir Jarbas" brings back what was on screen.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/island-mode-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir, JARBAS_TEST_VOICE=fake and
// JARBAS_TEST_AGENTS=fake (the permission card comes from a fake Claude session through the real hook script). Voice and
// routine states are pushed from the main process on the real main→renderer channel. Playwright's input does not go
// through the OS, so the click-through of the transparent area is checked by the calls main makes to
// setIgnoreMouseEvents, not physically. Needs a display; not part of `pnpm test`.
import { spawn } from 'node:child_process';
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
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-island-mode-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-island-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const projectDir = path.join(tmp, 'proj');
fs.mkdirSync(projectDir, { recursive: true });
const hooksLog = path.join(dataDir, 'fake-agent.log.hooks');
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'JARBAS_TEST_HUD' || !k.toUpperCase().startsWith('JARBAS_')));
const env = { ...baseEnv, JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_AGENTS: 'fake', JARBAS_TEST_BRAIN: 'scripted' };

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(ok ? 'OK  ' : 'FAIL', name, detail);
};
async function waitFor(fn, what, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(100);
  }
}
const hookAnswers = () => (fs.existsSync(hooksLog) ? fs.readFileSync(hooksLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/** Every window main has, by page file name. */
const windowsInfo = (app) =>
  app.evaluate(({ BrowserWindow, screen }) => ({
    workArea: screen.getPrimaryDisplay().workArea,
    windows: BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed() && !w.webContents.isDestroyed())
      .map((w) => ({ page: w.webContents.getURL().split('?')[0].split('/').pop(), visible: w.isVisible(), focused: w.isFocused(), top: w.isAlwaysOnTop(), bounds: w.getBounds() })),
  }));
/** The pages on screen, sorted (the hidden audio window never counts). */
const visiblePages = async (app) => (await windowsInfo(app)).windows.filter((w) => w.visible).map((w) => w.page).sort();
const islandWindow = async (app) => (await windowsInfo(app)).windows.find((w) => w.page === 'island.html');
const pageOf = (app, name) => app.windows().find((p) => p.url().split('?')[0].endsWith(name));
const waitPage = (app, name) => waitFor(() => pageOf(app, name), `page ${name}`, 60_000);
const push = (app, msg) =>
  app.evaluate(({ BrowserWindow }, m) => {
    for (const w of BrowserWindow.getAllWindows()) if (w.webContents.getURL().includes('island.html')) w.webContents.send('jarbas:m2r', m);
  }, msg);
const request = (page, req) =>
  page.evaluate(
    (r) =>
      new Promise((resolve) => {
        const id = `e2e:${Math.random().toString(36).slice(2)}`;
        const timer = setTimeout(() => resolve({ ok: false, error: 'e2e_timeout' }), 20_000);
        const off = window.jarbas.on((m) => {
          if (m.type === 'response' && m.id === id) {
            clearTimeout(timer);
            off();
            resolve(m);
          }
        });
        window.jarbas.send({ type: 'request', id, req: r });
      }),
    req,
  );

const errors = [];
let island;
const shot = async (name) => {
  await sleep(350); // the state's entrance animation
  await island.screenshot({ path: path.join(shots, `${name}.png`), omitBackground: true });
};
const pill = () => island.locator('[data-ui="island-pill"]');
const mode = () => pill().getAttribute('data-mode');
const waitMode = (m) => waitFor(async () => (await mode()) === m, `island mode ${m}`, 20_000);
const pillSize = async () => {
  await sleep(350); // past the entrance animation (it scales the pill)
  const b = await pill().boundingBox();
  return { w: Math.round(b.width), h: Math.round(b.height) };
};
/** Over the pill, then far from it (still inside the window's transparent area). */
const hoverPill = () => pill().hover();
const leavePill = () => island.mouse.move(3, 110);
async function collapsedIsland(app) {
  island = await waitPage(app, 'island.html');
  island.on('pageerror', (e) => errors.push(String(e)));
  await island.waitForSelector('[data-ui="island-pill"]');
  // record every click-through change main makes on this window
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('island.html'));
    globalThis.__e2eIgnore = [];
    const real = w.setIgnoreMouseEvents.bind(w);
    w.setIgnoreMouseEvents = (on, o) => {
      globalThis.__e2eIgnore.push(on);
      real(on, o);
    };
  });
  return island;
}
const ignoreCalls = (app) => app.evaluate(() => [...globalThis.__e2eIgnore]);

let app;
let pid;
let exitCode = 0;
try {
  app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir], cwd: repoRoot, env });
  const canvas = await waitPage(app, 'index.html');
  await canvas.waitForSelector('.jc-canvas', { timeout: 60_000 });
  await canvas.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 90_000 });
  try {
    pid = JSON.parse(fs.readFileSync(path.join(dataDir, 'run', 'daemon.json'), 'utf8')).pid;
  } catch {
    pid = undefined;
  }
  log('connected');
  check('Ctrl+Shift+I is registered as a global shortcut', await app.evaluate(({ globalShortcut }) => globalShortcut.isRegistered('CommandOrControl+Shift+I')));

  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, projectDir);
  await canvas.evaluate(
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
  await request(canvas, { type: 'register_project', root: projectDir, name: 'e2e' });
  const spawned = await request(canvas, { type: 'spawn_session', spec: { kind: 'pty', preset: 'claude', projectRoot: projectDir, title: 'sessão fake' } });
  check('(setup) a fake Claude session is running', spawned.ok === true && !!spawned.result?.id, JSON.stringify(spawned).slice(0, 160));
  const sessionId = spawned.result.id;
  await waitFor(async () => (await canvas.locator('.jw-badge', { hasText: 'rodando' }).count()) >= 1, 'session running');

  // ---- canvas mode: the title bar's button ----
  await canvas.getByRole('button', { name: 'Recolher para a ilha' }).first().click();
  await collapsedIsland(app);
  await waitFor(async () => (await visiblePages(app)).join() === 'island.html', 'only the island');
  {
    const w = await islandWindow(app);
    const info = await windowsInfo(app);
    check('canvas: only the island is on screen', true);
    check('the island window is at the top centre, always on top, without the focus', w.bounds.y === info.workArea.y && Math.abs(w.bounds.x + w.bounds.width / 2 - (info.workArea.x + info.workArea.width / 2)) <= 1 && w.top && !w.focused, JSON.stringify(w));
  }
  await waitFor(async () => (await island.locator('.ip-count').innerText().catch(() => '')) === '1', 'session count');
  await waitMode('rest');
  {
    const s = await pillSize();
    check('rest: a ~120×28 pill with the count of running sessions', s.w === 120 && s.h === 28, JSON.stringify(s));
  }
  await shot('01-repouso');

  // ---- hover: quick controls, and the window takes the mouse only over the pill ----
  await hoverPill();
  await waitMode('controls');
  {
    const labels = (await island.locator('.ip-controls button').allInnerTexts()).map((t) => t.trim());
    check('hover: mic, Abrir Jarbas, Painel, Menu', labels.join('|') === 'Silenciar|Abrir Jarbas|Painel|Menu', labels.join('|'));
  }
  await shot('02-controles');
  await waitFor(async () => (await ignoreCalls(app)).at(-1) === false, 'takes the mouse over the pill');
  await leavePill();
  await waitMode('rest');
  check('away from the pill the mouse passes through again (setIgnoreMouseEvents)', (await ignoreCalls(app)).at(-1) === true, JSON.stringify(await ignoreCalls(app)));
  await pill().focus();
  await waitMode('controls');
  check('keyboard focus shows the controls too', true);
  await island.evaluate(() => document.activeElement.blur());
  await waitMode('rest');

  // ---- voice states (pushed from main on the real channel) ----
  // a real voice_state of this app (the mute toggled twice, so main has something new to say)
  const base = await canvas.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no voice_state')), 15_000);
        const off = window.jarbas.on((m) => {
          if (m.type === 'voice_state') {
            clearTimeout(timer);
            off();
            window.jarbas.send({ type: 'voice_set', muted: false });
            resolve(m.state);
          }
        });
        window.jarbas.send({ type: 'voice_set', muted: true });
      }),
  );
  await sleep(500);
  const voice = (phase, mic, live = {}) => push(app, { type: 'voice_state', state: { ...base, enabled: true, muted: false, phase, mic, ...live } });
  await voice('listening', 'listening', { partialText: 'mostra as minhas sessões', level: 0.7 });
  await waitMode('active');
  await waitFor(async () => (await island.locator('.ip-caption').innerText()).includes('mostra as minhas sessões'), 'live caption');
  {
    const s = await pillSize();
    const w = await islandWindow(app);
    check('listening: 420×64 with the live caption and the level bars', s.w === 420 && s.h === 64 && (await island.locator('.ip-level i').count()) === 5, JSON.stringify(s));
    check('growing did not change the window (no flicker)', w.bounds.width === 460 && w.bounds.height === 120, JSON.stringify(w.bounds));
  }
  await shot('03-ouvindo');
  await voice('thinking', 'watching', { heard: 'Mostra as minhas sessões.' });
  await waitFor(async () => (await pill().getAttribute('data-tone')) === 'thinking', 'thinking tone');
  await shot('04-transcrevendo-pensando');
  await push(app, { type: 'push', msg: { type: 'brain_message', text: 'Você tem uma sessão rodando.', final: true } });
  await voice('speaking', 'watching');
  await waitFor(async () => (await island.locator('.ip-caption').innerText()).includes('uma sessão rodando'), 'reply caption');
  await shot('05-falando');
  await voice('sleeping', 'watching');
  const left = Date.now();
  await sleep(1500);
  check('it stays grown a few seconds after the last activity', (await mode()) === 'active');
  await waitMode('rest');
  check('…and goes back to rest', Date.now() - left < 15_000, `${Date.now() - left} ms`);
  await voice('off', 'off');

  // ---- a routine running ----
  await push(app, { type: 'routines_state', state: { routines: [{ id: 'bom-dia', name: 'Bom dia', enabled: true, trigger: { kind: 'phrase', text: 'bom dia' }, actions: [{ kind: 'brain_say', text: 'resuma o dia' }] }], running: 'bom-dia' } });
  const routineShown = await waitMode('routine').then(() => true, () => false);
  check('a running routine: its name and "Parar"', routineShown && (await island.locator('.ip-caption').innerText()).includes('Bom dia') && (await island.getByRole('button', { name: 'Parar' }).count()) === 1);
  if (routineShown) await shot('06-rotina');
  await push(app, { type: 'routines_state', state: { routines: [] } });
  await waitMode('rest');

  // ---- a real permission card: it grows by itself; destructive is click-only ----
  await request(canvas, { type: 'send_keys', sessionId, data: 'hook Bash rm -rf zzMARCADORzz\r' });
  await waitMode('attention');
  const card = island.locator('.ji-approval', { hasText: 'Claude pede permissão' });
  await waitFor(async () => (await card.count()) === 1, 'the permission card');
  await sleep(500);
  {
    const text = await card.innerText();
    const w = await islandWindow(app);
    const b = await card.boundingBox();
    check('attention: the same permission card, destructive warning and click-only hint', text.includes('rm -rf zzMARCADORzz') && text.includes('⚠ destrutivo') && text.includes('só o clique do mouse confirma'), text.replace(/\n/g, ' | ').slice(0, 200));
    check('the window grew downward to hold the whole card', w.bounds.height > 120 && b.y + b.height <= w.bounds.height, JSON.stringify({ window: w.bounds, card: b }));
    const overflow = await pill().evaluate((el) => el.scrollHeight - el.clientHeight);
    check('…with no scrollbar', overflow <= 0, `${overflow} px`);
    check('nothing ran without the click', hookAnswers().length === 0);
  }
  await shot('07-atencao-permissao');
  // an untrusted (synthetic) click releases nothing
  await sleep(700);
  await card.getByRole('button', { name: 'Permitir uma vez' }).evaluate((b) => b.click());
  await sleep(800);
  check('a scripted click does not release a destructive request', hookAnswers().length === 0);
  await card.getByRole('button', { name: 'Recusar' }).click();
  await waitFor(async () => hookAnswers().length === 1, 'the hook answer', 15_000);
  check('a real click answers it (deny)', hookAnswers()[0].decision === 'deny', JSON.stringify(hookAnswers()[0]));
  await leavePill();
  await waitMode('rest');
  await waitFor(async () => (await islandWindow(app)).bounds.height === 120, 'window shrunk back');
  check('the window shrank back', true);

  // ---- drag along the top ----
  let draggedX;
  {
    const before = (await islandWindow(app)).bounds;
    const save = path.join(dataDir, 'desktop', 'island.json');
    await island.evaluate(() => window.jarbas.send({ type: 'island_drag', dx: -200, done: true }));
    await waitFor(() => fs.existsSync(save), 'island.json');
    const after = (await islandWindow(app)).bounds;
    draggedX = after.x;
    check('a drag moves it sideways only and remembers the position of this display', after.x === before.x - 200 && after.y === before.y, JSON.stringify({ before, after, saved: fs.readFileSync(save, 'utf8').trim() }));
  }

  // ---- restore with "Abrir Jarbas" ----
  await hoverPill();
  await island.locator('.ip-open').click();
  await waitFor(async () => (await visiblePages(app)).join() === 'index.html', 'canvas back');
  check('"Abrir Jarbas" brings the canvas back and the island goes', (await islandWindow(app)) === undefined);

  // ---- the canvas's own minimize button (preference on), then the app opened again (second instance) ----
  await canvas.locator('.jt-btn[aria-label="Minimizar"]').click();
  await collapsedIsland(app);
  await waitFor(async () => (await visiblePages(app)).join() === 'island.html', 'only the island');
  check('the canvas minimize button collapses to the island', true);
  check('the island remembered its position', (await islandWindow(app)).bounds.x === draggedX, JSON.stringify({ x: (await islandWindow(app)).bounds.x, draggedX }));
  const second = spawn(electronPath, [appDir, '--data-dir', dataDir], { cwd: repoRoot, env, stdio: 'ignore' });
  await waitFor(async () => (await visiblePages(app)).join() === 'index.html', 'restored by the second instance', 60_000);
  check('opening the app again restores it', true);
  second.kill();

  // ---- system mode: dock button, everything put away, only what was on screen comes back ----
  await canvas.evaluate(() => window.jarbas.send({ type: 'mode_set', mode: 'system' }));
  const dock = await waitPage(app, 'dock.html');
  await waitPage(app, 'session.html');
  await waitFor(async () => {
    const v = await visiblePages(app);
    return v.includes('dock.html') && v.includes('session.html');
  }, 'system windows', 60_000);
  await sleep(1500);
  const before = await visiblePages(app);
  await dock.getByRole('button', { name: 'Recolher para a ilha' }).click();
  await collapsedIsland(app);
  await waitFor(async () => (await visiblePages(app)).join() === 'island.html', 'only the island');
  check('system: the dock button puts away dock and session windows', true, `before: ${before.join(', ')}`);
  await waitFor(async () => (await island.locator('.ip-count').innerText().catch(() => '')) === '1', 'session count');
  check('the session kept running', true);
  await shot('08-sistema-repouso');
  // a card while collapsed, in system mode: it shows on the island only
  await push(app, { type: 'push', msg: { type: 'brain_request', request: { id: 'e2e-req', action: 'send_to_session', sessionId, summary: 'Enviar "pnpm test" para a sessão fake', createdAt: Date.now(), expiresAt: Date.now() + 60_000 } } });
  const asked = await waitMode('attention').then(() => true, () => false);
  check('system: an approval card grows the island', asked && (await island.locator('.ji-approval').count()) === 1);
  if (asked) await shot('09-sistema-atencao');
  check('…and no other window came up for it', (await visiblePages(app)).join() === 'island.html');
  await island.locator('.ip-row .ip-btn', { hasText: 'Abrir Jarbas' }).click();
  await waitFor(async () => (await visiblePages(app)).includes('dock.html'), 'dock back');
  await sleep(1000);
  const after = await visiblePages(app);
  check('system: restore brings back exactly what was on screen', after.join() === before.join(), `before: ${before.join(', ')} | after: ${after.join(', ')}`);
  check('no page error in the island', errors.length === 0, errors.join(' | '));
} catch (e) {
  check('e2e run', false, e instanceof Error ? e.stack : String(e));
} finally {
  if (app) await app.close().catch(() => {});
  if (pid) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  log(`${results.length - failed}/${results.length} checks passed; screenshots in ${shots}`);
  exitCode = failed > 0 ? 1 : 0;
}
process.exit(exitCode);
