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
import { execFileSync, spawn } from 'node:child_process';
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
// no HUD of its own on a second monitor: the island is then the only reader of the world feed
const env = { ...baseEnv, JARBAS_TEST_HUD: 'single', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_AGENTS: 'fake', JARBAS_TEST_BRAIN: 'scripted' };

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
/** The capsule with its ears and glow, on the transparent window. */
const shot = async (name) => {
  await sleep(450); // past the size transition and the cross-fade
  const b = await island.locator('[data-ui="island-pill"]').boundingBox();
  const vw = await island.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const x = Math.max(0, b.x - 28);
  await island.screenshot({ path: path.join(shots, `${name}.png`), omitBackground: true, clip: { x, y: 0, width: Math.min(vw.w - x, b.width + 56), height: Math.min(vw.h, b.height + 24) } });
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
const leavePill = () => island.mouse.move(3, 250);
const openTab = async (id) => {
  await hoverPill();
  await waitMode('hub');
  await island.locator(`#ip-tab-${id}`).click();
  await island.locator(`[data-ui="island-view-${id}"]`).waitFor();
};
const view = (id) => island.locator(`[data-ui="island-view-${id}"]`);
/** The outer ring's angle now and a second later, and whether anything loops by itself. */
const ringMotion = () =>
  island.evaluate(async () => {
    const read = () => getComputedStyle(document.querySelector('.ip-r-outer')).transform;
    const before = read();
    await new Promise((r) => setTimeout(r, 1000));
    return { turned: read() !== before, loops: document.getAnimations().filter((a) => a.effect.getTiming().iterations === Infinity).length };
  });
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
  check('Ctrl+Alt+J is registered as a global shortcut', await app.evaluate(({ globalShortcut }) => globalShortcut.isRegistered('CommandOrControl+Alt+J')));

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

  // the world feed goes through main's real reader; only its network is replaced (nothing leaves this machine)
  await app.evaluate(() => {
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('signs.json')) return new Response(JSON.stringify({ omega: { level: 3 }, tension: { level: 4 } }));
      if (u.includes('/rest/v1/events')) {
        const at = (min) => new Date(Date.now() - min * 60_000).toISOString();
        return new Response(
          JSON.stringify([
            { title: 'Cabo submarino rompido deixa três países com internet lenta', category: 'infra', location: 'Mar Vermelho', event_timestamp: at(12), source_name: 'Agência', source_url: 'https://example.org/a' },
            { title: 'Banco central anuncia corte surpresa de juros <img src=x onerror=alert(1)>', category: 'economy', location: 'Brasília', event_timestamp: at(95), source_name: 'Agência', source_url: 'https://example.org/b' },
            { title: 'Terremoto de magnitude 6,1 atinge a costa do Chile sem alerta de tsunami', category: 'quake', location: 'Chile', event_timestamp: at(200), source_name: 'Agência', source_url: 'https://example.org/c' },
            { title: 'Quarta manchete que não cabe na ilha', category: 'other', event_timestamp: at(300), source_name: 'Agência', source_url: 'https://example.org/d' },
          ]),
        );
      }
      return real(url, init);
    };
  });
  for (const title of ['Revisar o relatório de vendas', 'Atualizar a documentação da ilha']) await request(canvas, { type: 'create_task', title });
  const task = await request(canvas, { type: 'create_task', title: 'Corrigir o login do site' });
  await request(canvas, { type: 'update_task', id: task.result.id, status: 'em_andamento' });
  const soon = new Date(Date.now() + 3 * 3_600_000);
  await canvas.evaluate(
    ({ hour, minute }) => {
      const save = (id, name, trigger) => window.jarbas.send({ type: 'routines_set', routine: { id, name, enabled: true, trigger, actions: [{ kind: 'greet' }] } });
      save('rotina-bom-dia', 'Bom dia', { kind: 'phrase', text: 'bom dia' });
      save('rotina-boa-noite', 'Boa noite', { kind: 'phrase', text: 'boa noite' });
      save('fechar-o-dia', 'Fechar o dia', { kind: 'daily', hour, minute });
    },
    { hour: soon.getHours(), minute: soon.getMinutes() },
  );
  await sleep(800);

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
  await waitFor(async () => (await island.locator('.ip-count').innerText().catch(() => '')).trim() === '1', 'session count');
  await waitMode('rest');
  {
    const s = await pillSize();
    check('rest: a ~200×34 capsule with the reactor, the clock and the running session', s.w === 200 && s.h === 34, JSON.stringify(s));
    const clock = await island.locator('.ip-clock').innerText();
    check('rest: the clock is HH:MM', /^\d\d:\d\d$/.test(clock), clock);
    await waitFor(async () => (await island.locator('.ip-badge.ip-tasks').count()) === 1, 'the task badge');
    check('rest: badges only when non-zero (running 1, tasks in progress 1, nobody waiting)', (await island.locator('.ip-badge.ip-tasks').innerText()).trim() === '1' && (await island.locator('.ip-badge.ip-waiting').count()) === 0);
  }
  await shot('01-repouso');

  // ---- the hub: hover opens it, one view per tab ----
  await hoverPill();
  await waitMode('hub');
  {
    const s = await pillSize();
    const labels = (await island.locator('.ip-controls button').allInnerTexts()).map((t) => t.trim());
    check('hover opens the 440×236 hub', s.w === 440 && s.h === 236, JSON.stringify(s));
    check('Agora: mic, Abrir Jarbas, Painel, Menu', labels.join('|') === 'Silenciar|Abrir Jarbas|Painel|Menu', labels.join('|'));
    const stats = await island.evaluate(() => ['running', 'waiting', 'tasks', 'next'].map((k) => document.querySelector(`[data-ui="stat-${k}"]`)?.textContent));
    check('Agora: the numbers equal the state and the next routine is the daily one', stats[0] === '1' && stats[1] === '0' && stats[2] === '1' && stats[3].startsWith('Fechar o dia'), stats.join('|'));
  }
  await shot('02-hub-agora');
  await waitFor(async () => (await ignoreCalls(app)).at(-1) === false, 'takes the mouse over the pill');
  const t0 = Date.now();
  await leavePill();
  await waitMode('rest');
  check('leaving closes it after a short grace time', Date.now() - t0 >= 240, `${Date.now() - t0} ms`);
  check('away from the pill the mouse passes through again (setIgnoreMouseEvents)', (await ignoreCalls(app)).at(-1) === true, JSON.stringify((await ignoreCalls(app)).slice(-4)));

  await openTab('sessoes');
  {
    const rows = await view('sessoes').locator('[data-ui="island-session"]').allInnerTexts();
    check('Sessões: the running session with its agent, title and age', rows.length === 1 && /claude code/i.test(rows[0]) && rows[0].includes('sessão fake') && /agora|há/.test(rows[0]), rows.join(' | '));
  }
  await shot('03-hub-sessoes');
  await openTab('tarefas');
  {
    const rows = await view('tarefas').locator('[data-ui="island-task"]').allInnerTexts();
    check('Tarefas: the three tasks, the one in progress first', rows.length === 3 && rows[0].includes('Corrigir o login') && /em andamento/i.test(rows[0]), rows.join(' | ').replace(/\n/g, ' '));
  }
  await shot('04-hub-tarefas');
  await openTab('mundo');
  await waitFor(async () => (await view('mundo').locator('[data-ui="island-headline"]').count()) === 3, 'headlines from the feed', 15_000);
  {
    const text = await view('mundo').innerText();
    check('Mundo: indexes and three headlines from main\'s feed, as plain text, no links', text.includes('3/5') && text.includes('4/5') && text.includes('<img src=x') && !text.includes('Quarta manchete') && (await view('mundo').locator('a, img').count()) === 0, text.replace(/\n/g, ' ').slice(0, 200));
  }
  await shot('05-hub-mundo');
  await openTab('rotinas');
  {
    const next = await view('rotinas').locator('[data-ui="island-next"]').allInnerTexts();
    const greet = (await view('rotinas').locator('[data-ui="island-greeting"]').allInnerTexts()).map((t) => t.trim());
    check('Rotinas: the next routine and the two ready greetings', next.length === 1 && next[0].includes('Fechar o dia') && greet.join('|') === 'Bom dia|Boa noite', `${next.join()} / ${greet.join()}`);
  }
  await shot('06-hub-rotinas');
  {
    const file = path.join(dataDir, 'desktop', 'routines.json');
    const lastRun = () => JSON.parse(fs.readFileSync(file, 'utf8')).routines.find((r) => r.id === 'rotina-bom-dia')?.lastRunAt;
    const before = lastRun();
    const play = view('rotinas').getByRole('button', { name: 'Executar Bom dia agora' });
    await play.evaluate((b) => b.click());
    await sleep(500);
    check('Rotinas: a scripted click runs nothing', lastRun() === before);
    await play.click();
    const ran = await waitFor(() => lastRun() !== before, 'the routine ran', 10_000).then(() => true, () => false);
    check('Rotinas: a real click on play runs the saved routine in main', ran);
  }
  await sleep(1500);

  // ---- keyboard, pin and Esc ----
  await openTab('agora');
  await island.locator('#ip-tab-agora').press('ArrowRight');
  check('arrows move between tabs and take the focus', (await island.locator('#ip-tab-sessoes').getAttribute('aria-selected')) === 'true' && (await island.evaluate(() => document.activeElement.id)) === 'ip-tab-sessoes');
  await island.keyboard.press('Tab');
  check('Tab goes on to the next tab', (await island.evaluate(() => document.activeElement.id)) === 'ip-tab-tarefas');
  await island.keyboard.press('Enter');
  check('Enter selects it', (await view('tarefas').count()) === 1);
  await island.keyboard.press('Escape');
  await waitMode('rest');
  check('Esc closes the hub', true);
  await leavePill();
  await sleep(100);
  await hoverPill();
  await waitMode('hub');
  check('the last tab is remembered', (await view('tarefas').count()) === 1);
  await island.getByRole('button', { name: 'Fixar o painel da ilha' }).click();
  await leavePill();
  await sleep(900);
  check('a click on the reactor pins the hub open', (await mode()) === 'hub');
  await shot('07-hub-fixado');
  await hoverPill();
  await island.getByRole('button', { name: 'Soltar o painel da ilha' }).click();
  await leavePill();
  await waitMode('rest');
  check('another click unpins it', true);
  await hoverPill();
  await island.getByRole('button', { name: 'Fixar o painel da ilha' }).click();
  await leavePill();
  await island.keyboard.press('Escape');
  await waitMode('rest');
  check('Esc unpins it', true);
  await pill().focus();
  await island.keyboard.press('Shift');
  await waitMode('hub');
  check('keyboard focus opens it too', true);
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
  await voice('listening', 'listening', { partialText: 'mostra as minhas sessões', level: 0.2 });
  await waitMode('active');
  for (const level of [0.3, 0.55, 0.8, 0.95, 0.6, 0.35, 0.2, 0.45, 0.75, 0.9, 0.5, 0.25, 0.4, 0.7, 0.85, 0.5]) {
    await voice('listening', 'listening', { partialText: 'mostra as minhas sessões', level });
    await sleep(40);
  }
  await waitFor(async () => (await island.locator('.ip-caption').innerText()).includes('mostra as minhas sessões'), 'live caption');
  {
    const s = await pillSize();
    const w = await islandWindow(app);
    const bars = await island.locator('.ip-level i').evaluateAll((els) => new Set(els.map((e) => e.style.transform)).size);
    check('listening: 440×76 with the label, the live caption and a waveform of the real levels', s.w === 440 && s.h === 76 && (await island.locator('.ip-level i').count()) === 36 && bars > 5 && /ouvindo/i.test(await island.locator('.ip-state').innerText()), JSON.stringify({ s, bars }));
    check('growing did not change the window (no flicker)', w.bounds.width === 500 && w.bounds.height === 264, JSON.stringify(w.bounds));
  }
  await shot('08-ouvindo');
  await voice('thinking', 'watching', { heard: 'Mostra as minhas sessões.' });
  await waitFor(async () => (await pill().getAttribute('data-tone')) === 'thinking', 'thinking tone');
  await shot('09-pensando');
  await push(app, { type: 'push', msg: { type: 'brain_message', text: 'Você tem uma sessão rodando.', final: true } });
  await voice('speaking', 'watching');
  await waitFor(async () => (await island.locator('.ip-caption').innerText()).includes('uma sessão rodando'), 'reply caption');
  await shot('10-falando');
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
  if (routineShown) await shot('11-rotina');
  await push(app, { type: 'routines_state', state: { routines: [] } });
  await waitMode('rest');

  // ---- "Efeitos 3D" off: nothing loops ----
  {
    const moving = await ringMotion();
    await canvas.evaluate(() => window.jarbas.send({ type: 'effects3d_set', mode: 'desligado' }));
    await waitFor(async () => (await island.locator('.ip-root[data-still]').count()) === 1, 'still');
    const still = await ringMotion();
    check('at rest the rings step without any endless animation; "Efeitos 3D" off stops them', moving.turned && moving.loops === 0 && !still.turned && still.loops === 0, JSON.stringify({ moving, still }));
    await canvas.evaluate(() => window.jarbas.send({ type: 'effects3d_set', mode: 'ligado' }));
  }

  // ---- the cost at rest (JARBAS_E2E_COST=1): CPU seconds of the island's renderer and of the GPU process ----
  if (process.env.JARBAS_E2E_COST === '1') {
    const pids = await app.evaluate(({ app: a, BrowserWindow }) => ({
      renderer: BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('island.html')).webContents.getOSProcessId(),
      gpu: a.getAppMetrics().find((m) => m.type === 'GPU').pid,
    }));
    const cpu = (pid) => Number(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).TotalProcessorTime.TotalMilliseconds`], { encoding: 'utf8' }).trim().replace(',', '.'));
    const measure = async (label) => {
      await sleep(5000);
      const a = { r: cpu(pids.renderer), g: cpu(pids.gpu), t: Date.now() };
      await sleep(20_000);
      const b = { r: cpu(pids.renderer), g: cpu(pids.gpu), t: Date.now() };
      const pct = (x) => ((100 * x) / (b.t - a.t)).toFixed(2);
      log('COST', label, `renderer ${pct(b.r - a.r)}% gpu ${pct(b.g - a.g)}% of one core over ${((b.t - a.t) / 1000).toFixed(1)} s`);
    };
    await leavePill();
    await waitMode('rest');
    await measure('rest');
    await measure('rest');
    await measure('rest');
    await canvas.evaluate(() => window.jarbas.send({ type: 'effects3d_set', mode: 'desligado' }));
    await measure('rest, Efeitos 3D off');
    await canvas.evaluate(() => window.jarbas.send({ type: 'effects3d_set', mode: 'ligado' }));
    await hoverPill();
    await waitMode('hub');
    await measure('hub open');
    await leavePill();
    await waitMode('rest');
  }

  // ---- the whole window over a light background: the glow must fade out, never end in a straight line ----
  const onLight = async (name) => {
    check(`${name}: the page is as tall as its window (nothing clips the glow)`, await island.evaluate(() => document.body.getBoundingClientRect().height === window.innerHeight));
    await island.evaluate(() => (document.documentElement.style.background = '#f4f5f7'));
    await sleep(450);
    await island.screenshot({ path: path.join(shots, `${name}.png`) });
    await island.evaluate(() => (document.documentElement.style.background = ''));
  };
  await hoverPill();
  await waitMode('hub');
  await onLight('17-janela-clara-hub');
  await leavePill();
  await waitMode('rest');

  // ---- crowded views: long texts, more rows than fit, stale data, a routine running ----
  {
    const long = 'refatorar o módulo de pagamentos e revisar todos os testes de integração antes do fim do dia';
    const now = Date.now();
    for (let i = 1; i <= 5; i++) {
      await push(app, { type: 'push', msg: { type: 'session_update', session: { id: `vis-${i}`, nodeId: `n${i}`, role: 'worker', status: i === 2 ? 'waiting_user' : 'running', kind: 'pty', preset: i % 2 ? 'codex' : 'claude', projectRoot: projectDir, title: `${i}. ${long}`, createdAt: now - i * 600_000, updatedAt: now - i * 600_000 } } });
    }
    await push(app, { type: 'hud_world', world: { omega: 5, tension: 5, stale: true, headlines: [1, 2, 3].map((i) => ({ title: `${i}. ${long} em várias capitais do mundo, segundo agências internacionais de notícias`.slice(0, 160), place: 'São José dos Campos', at: now - i * 7_200_000 })) } });
    const action = [{ kind: 'greet' }];
    const daily = (id, name) => ({ id, name, enabled: true, trigger: { kind: 'daily', hour: 23, minute: 59 }, actions: action });
    await push(app, { type: 'routines_state', state: { running: 'r1', routines: [daily('r1', `Rotina um ${long.slice(0, 30)}`), daily('r2', 'Rotina dois'), daily('r3', 'Rotina três'), daily('rotina-bom-dia', 'Bom dia'), daily('rotina-boa-tarde', 'Boa tarde'), daily('rotina-boa-noite', 'Boa noite')] } });
    await waitMode('routine');
    await hoverPill();
    await island.getByRole('button', { name: 'Fixar o painel da ilha' }).click();
    await waitMode('hub');
    const clipped = [];
    for (const id of ['agora', 'sessoes', 'tarefas', 'mundo', 'rotinas']) {
      await island.locator(`#ip-tab-${id}`).click();
      await view(id).waitFor();
      await sleep(250);
      const over = await view(id).evaluate((el) => {
        const panel = el.getBoundingClientRect();
        return [...el.querySelectorAll('li, .ip-btn, .ip-extra')].filter((c) => c.getBoundingClientRect().bottom > panel.bottom + 1 || c.getBoundingClientRect().right > panel.right + 1).length;
      });
      if (over > 0) clipped.push(`${id}:${over}`);
      await shot(`15-cheio-${id}`);
    }
    check('crowded: every row stays inside the hub', clipped.length === 0, clipped.join());
    await island.getByRole('button', { name: 'Soltar o painel da ilha' }).click();
    await push(app, { type: 'routines_state', state: { routines: [] } });
    await push(app, { type: 'voice_state', state: { ...base, enabled: true, muted: true, phase: 'off', mic: 'off' } });
    await leavePill();
    await waitMode('rest');
    await shot('16-repouso-cheio-mudo');
    await voice('off', 'off');
  }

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
    check('the window grew downward to hold the whole card', w.bounds.height > 264 && b.y + b.height <= w.bounds.height, JSON.stringify({ window: w.bounds, card: b }));
    check('the card takes priority over the hub and the pending cards are counted', (await island.locator('.ip-hub').count()) === 0 && (await island.locator('.ip-pending').innerText()).trim() === '1 pedido');
    const overflow = await pill().evaluate((el) => el.scrollHeight - el.clientHeight);
    check('…with no scrollbar', overflow <= 0, `${overflow} px`);
    check('nothing ran without the click', hookAnswers().length === 0);
  }
  await shot('12-atencao-permissao');
  await onLight('18-janela-clara-cartao');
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
  await waitFor(async () => (await islandWindow(app)).bounds.height === 264, 'window shrunk back');
  check('the window shrank back', true);

  // ---- a real pointer drag on the pill's empty area ----
  {
    const before = (await islandWindow(app)).bounds;
    await hoverPill();
    await waitMode('hub');
    await sleep(400);
    const b = await island.locator('.ip-rail').boundingBox();
    await island.mouse.move(b.x + b.width / 2, b.y + 12);
    await island.mouse.down();
    await island.mouse.move(b.x + b.width / 2 - 60, b.y + 12, { steps: 4 });
    await island.mouse.up();
    await sleep(500);
    const after = (await islandWindow(app)).bounds;
    check('the pill still drags with the pointer', after.x < before.x && after.y === before.y, JSON.stringify({ before, after }));
    await leavePill();
    await waitMode('rest');
  }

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
  await openTab('agora');
  await island.locator('.ip-open').click();
  await waitFor(async () => (await visiblePages(app)).join() === 'index.html', 'canvas back');
  check('"Abrir Jarbas" brings the canvas back and the island goes', (await islandWindow(app)) === undefined);

  // ---- a click on a session in the island ----
  await canvas.getByRole('button', { name: 'Recolher para a ilha' }).first().click();
  await collapsedIsland(app);
  await openTab('sessoes');
  await view('sessoes').locator('[data-ui="island-session"]').click();
  await waitFor(async () => (await visiblePages(app)).join() === 'index.html', 'canvas back by the session');
  check('a session in the island restores the Jarbas', (await islandWindow(app)) === undefined);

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
  await waitFor(async () => (await island.locator('.ip-count').innerText().catch(() => '')).trim() === '1', 'session count');
  check('the session kept running', true);
  await waitMode('rest');
  await shot('13-sistema-repouso');
  // a card while collapsed, in system mode: it shows on the island only
  await push(app, { type: 'push', msg: { type: 'brain_request', request: { id: 'e2e-req', action: 'send_to_session', sessionId, summary: 'Enviar "pnpm test" para a sessão fake', createdAt: Date.now(), expiresAt: Date.now() + 60_000 } } });
  const asked = await waitMode('attention').then(() => true, () => false);
  check('system: an approval card grows the island', asked && (await island.locator('.ji-approval').count()) === 1);
  if (asked) await shot('14-sistema-atencao');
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
