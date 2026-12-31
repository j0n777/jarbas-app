// End-to-end check of the session list ("Sessões": sidebar, dialog, organizer), with a fake home (JARBAS_TEST_HOME) and
// the scripted brain (no model: "Só por pasta" organizes, "Organizar com IA" answers that it is unavailable).
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/board-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir (never the real %APPDATA%, never
// the real ~/.claude or ~/.codex). Needs a display; not part of `pnpm test`.
//
// Scenario: the fake home holds Claude Code sessions in two folders and one Codex rollout → the sidebar offers the
// index consent, then to organize → "Só por pasta" → preview → "Aplicar" → groups on the board → "Desfazer" → rename
// with F2 → a session dragged to a group, kept after a reload → "Continuar no Jarbas" (fake agent) and its window
// maximized beside the sidebar → the list as a dialog (Menu → Trabalho → Sessões), in canvas and in system mode → the
// narrow window's sheet → a fresh data dir: the offer in "Primeiros passos" → 1500 indexed sessions: scroll frame
// times. The fake homes are untouched by the list.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceOnly, seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-board-shots'));
fs.mkdirSync(shots, { recursive: true });

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(ok ? 'OK  ' : 'FAIL', name, detail);
};
/** Polls `fn` until truthy; a throw counts as "not yet". */
async function waitFor(fn, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch (e) {
      lastError = e;
      v = undefined;
    }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}${lastError ? ` (last error: ${lastError instanceof Error ? lastError.message.split('\n')[0] : lastError})` : ''}`);
    await sleep(100);
  }
}
const reached = (fn, what, timeoutMs) => waitFor(fn, what, timeoutMs).catch(() => false);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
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
const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** Every path under `dir` with type, size, mtime and (files) the sha256 of the content: the "nothing was written" proof. */
function snapshot(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      const st = fs.lstatSync(p);
      const kind = st.isSymbolicLink() ? 'l' : st.isDirectory() ? 'd' : 'f';
      out.push(`${rel}/${e.name} ${kind} ${st.size} ${Math.round(st.mtimeMs)}${kind === 'f' ? ` ${sha(p)}` : ''}`);
      if (kind === 'd') walk(p, `${rel}/${e.name}`);
    }
  };
  walk(dir, '');
  return out.join('\n');
}
const encodeClaudeProjectDir = (cwd) => cwd.replace(/[\\/:]/g, '-');
const line = (o) => `${JSON.stringify(o)}\n`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-board-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
/** The stand-in for `~` (the daemon takes JARBAS_TEST_HOME only with a temporary data dir). */
const home = path.join(tmp, 'home');
/** The sessions' folders: OUTSIDE the jarbas-e2e-* tree (such folders are ignored by the scan, by design). */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'board-proj-'));
const loja = path.join(root, 'loja');
const site = path.join(root, 'site');
const uuid = (n) => `0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c${String(n).padStart(2, '0')}`;
[
  [loja, 'Corrige o checkout'],
  [loja, 'Ajusta o frete da loja'],
  [loja, 'Cria a pagina de produto'],
  [site, 'Refaz o menu do site'],
  [site, 'Publica o blog'],
].forEach(([cwd, title], n) => {
  fs.mkdirSync(cwd, { recursive: true });
  const dir = path.join(home, '.claude', 'projects', encodeClaudeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const at = `2026-10-0${n + 1}T12:00:00.000Z`;
  fs.writeFileSync(path.join(dir, `${uuid(n)}.jsonl`), line({ type: 'user', sessionId: uuid(n), cwd, timestamp: at, message: { role: 'user', content: title } }) + line({ type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Feito.' }] } }));
});
const codexDir = path.join(home, '.codex', 'sessions', '2026', '10', '02');
fs.mkdirSync(codexDir, { recursive: true });
fs.writeFileSync(
  path.join(codexDir, `rollout-2026-10-02T09-00-00-${uuid(90)}.jsonl`),
  [
    line({ type: 'session_meta', timestamp: '2026-10-02T09:00:00.000Z', payload: { id: uuid(90), cwd: site, originator: 'codex_cli_rs', cli_version: '0.50.0' } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Adiciona testes ao parser' }] } }),
  ].join(''),
);
const homeBefore = snapshot(home);
const runtime = path.join(dataDir, 'run', 'daemon.json');
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'JARBAS_TEST_HUD' || !k.toUpperCase().startsWith('JARBAS_')));
const pids = new Map();
/** What the app printed, shown when a run aborts (a window that never comes up says why here). */
const output = [];
let launches = 0;
async function launch(dir = dataDir, fakeHome = home) {
  const a = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dir],
    cwd: repoRoot,
    env: { ...baseEnv, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HOME: fakeHome, JARBAS_TEST_AGENTS: 'fake' },
  });
  pids.set(`electron-${++launches}`, a.process().pid);
  for (const s of [a.process().stdout, a.process().stderr]) s?.on('data', (d) => output.push(String(d)));
  return a;
}
const trackDaemon = (dir) => {
  try {
    pids.set(`jarbasd-${launches}`, JSON.parse(fs.readFileSync(path.join(dir, 'run', 'daemon.json'), 'utf8')).pid);
  } catch {
    /* not up yet */
  }
};
const pageOf = (a, name) => a.windows().find((p) => p.url().split('?')[0].endsWith(name));
/** By its page, not `firstWindow()`: with a second monitor the HUD opens too and may come first. */
const mainWindow = (a) => waitFor(() => pageOf(a, 'index.html'), 'the canvas window', 60_000);
const readRuntime = () => {
  try {
    return JSON.parse(fs.readFileSync(runtime, 'utf8'));
  } catch {
    return undefined;
  }
};
async function connected(page) {
  await page.waitForSelector('.jc-canvas', { timeout: 60_000 });
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 90_000 });
  const r = readRuntime();
  if (r && ![...pids.values()].includes(r.pid)) pids.set('jarbasd', r.pid);
  return r;
}
/** A daemon request through the renderer's bridge; answers {ok:false, error:'e2e_timeout'} after 15 s instead of hanging. */
const request = (page, req) =>
  page.evaluate(
    (r) =>
      new Promise((resolve) => {
        const id = `e2e:${Math.random().toString(36).slice(2)}`;
        const timer = setTimeout(() => {
          off();
          resolve({ type: 'response', id, ok: false, error: 'e2e_timeout' });
        }, 15_000);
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
// ---- renderer helpers ----
const rail = (page) => page.getByRole('complementary', { name: 'Sessões' });
const dialog = (page) => page.locator('[role="dialog"][aria-modal="true"]');
const itemNames = (scope) => scope.locator('.jbd-item .jbd-name').allInnerTexts();
const shot = (page, name) => page.screenshot({ path: path.join(shots, name) });
const board = async (page) => (await request(page, { type: 'get_session_board' })).result;
const resize = (app, width, height) => app.evaluate(({ BrowserWindow }, s) => {
  for (const w of BrowserWindow.getAllWindows()) if (w.isVisible()) w.setContentSize(s.width, s.height);
}, { width, height });
/** Nothing of the list may cover the core, the island or the zoom buttons. */
const overlaps = (page) =>
  page.evaluate(() => {
    const box = (s) => document.querySelector(s)?.getBoundingClientRect();
    const side = box('.jbd-side');
    if (!side) return ['no sidebar'];
    return ['.jd-dock', '[data-ui="island"]', '.jc-zoom', '.jc-layout'].filter((s) => {
      const b = box(s);
      return b && b.width > 0 && b.left < side.right && b.right > side.left && b.top < side.bottom && b.bottom > side.top;
    });
  });

let app;
let exitCode = 0;
const t0 = Date.now();
try {
  app = await launch();
  let page = await mainWindow(app);
  await connected(page);
  await resize(app, 1400, 850);
  const tabButton = page.getByRole('button', { name: 'Sessões', exact: true });
  await waitFor(async () => (await rail(page).count()) > 0 || (await tabButton.count()) > 0, 'sidebar or its tab');
  if ((await rail(page).count()) === 0) await tabButton.click();

  await shot(page, 'board-1-consent.png');
  await rail(page).getByRole('button', { name: 'Conhecer todas (recomendado)' }).click();
  await reached(async () => (await board(page)).total >= 6, 'six sessions on the board', 40_000);
  const first = await board(page);
  check('the board holds the sessions of both tools after the consent', first.total === 6 && first.indexOn, `total=${first.total}`);
  await waitFor(async () => (await itemNames(rail(page))).length === 6, 'six rows');
  check('the offer asks before organizing', (await rail(page).getByText('Encontrei 6 sessões').count()) === 1);
  check('the sidebar covers neither core, island nor zoom', (await overlaps(page)).length === 0, (await overlaps(page)).join(' '));
  await shot(page, 'board-2-offer.png');

  await rail(page).getByRole('button', { name: 'Organizar com IA' }).click();
  check('without a model the AI option says so and changes nothing', !!(await reached(async () => (await rail(page).getByRole('alert').count()) > 0, 'ai unavailable')) && (await board(page)).groups.length === 0);

  await rail(page).getByRole('button', { name: 'Só por pasta' }).click();
  await dialog(page).waitFor();
  await sleep(700); // the window's opening animation
  await shot(page, 'board-3-preview.png');
  check('the preview changes nothing', (await board(page)).groups.length === 0);
  await dialog(page).getByRole('button', { name: 'Aplicar' }).click();
  await reached(async () => (await board(page)).groups.length >= 2, 'groups after apply');
  const organized = await board(page);
  check('"Aplicar" creates the folder groups and places the sessions', organized.groups.length >= 2 && organized.items.filter((i) => i.groupId).length === 6 && organized.offer === 'done', organized.groups.map((g) => g.name).join(', '));
  await waitFor(async () => (await rail(page).locator('.jbd-section').count()) >= 2, 'group rows');
  await shot(page, 'board-4-organized.png');

  await rail(page).getByRole('button', { name: 'Desfazer' }).first().click();
  await reached(async () => (await board(page)).groups.length === 0, 'undo');
  check('"Desfazer" puts it back', (await board(page)).groups.length === 0);

  const row = rail(page).locator('.jbd-item', { hasText: 'Publica o blog' });
  await row.click({ modifiers: ['Control'] });
  await row.focus();
  await page.keyboard.press('F2');
  await rail(page).getByRole('textbox', { name: 'Novo nome' }).fill('Blog no ar');
  await page.keyboard.press('Enter');
  await reached(async () => (await board(page)).items.some((i) => i.name === 'Blog no ar'), 'renamed');
  check('F2 renames on the board and keeps the original title', (await board(page)).items.some((i) => i.name === 'Blog no ar' && i.originalTitle === 'Publica o blog'));

  await rail(page).locator('.jbd-item', { hasText: 'Corrige o checkout' }).click();
  await rail(page).getByRole('button', { name: 'Continuar no Jarbas' }).waitFor();
  check('a click on an external session only shows its card', ((await request(page, { type: 'list_sessions' })).result ?? []).length === 0);
  await shot(page, 'board-5-card.png');

  await rail(page).getByRole('button', { name: 'Fechar', exact: true }).last().click();
  await rail(page).getByRole('button', { name: 'Novo grupo' }).click();
  await rail(page).getByRole('textbox', { name: 'Nome do grupo' }).fill('Vendas');
  await rail(page).getByRole('button', { name: 'Salvar' }).click();
  await reached(async () => (await board(page)).groups.length === 1, 'group created');
  await rail(page).locator('.jbd-item', { hasText: 'Ajusta o frete da loja' }).dragTo(rail(page).locator('.jbd-section', { hasText: 'Vendas' }));
  const inSales = async () => {
    const b = await board(page);
    const g = b.groups.find((x) => x.name === 'Vendas');
    return b.items.some((i) => i.originalTitle === undefined && i.name === 'Ajusta o frete da loja' && g && i.groupId === g.id);
  };
  check('dragging a row onto a group moves the session', !!(await reached(inSales, 'dragged')));
  await page.reload();
  await connected(page);
  await waitFor(async () => (await rail(page).locator('.jbd-item').count()) === 6, 'the list after the reload');
  check('…and a reload keeps it', (await inSales()) && (await rail(page).locator('.jbd-section', { hasText: 'Vendas' }).locator('.jbd-count').innerText()) === '1');

  await rail(page).locator('.jbd-item', { hasText: 'Corrige o checkout' }).click();
  await rail(page).getByRole('button', { name: 'Continuar no Jarbas' }).click();
  const win = page.locator('[data-window]').first();
  await win.waitFor({ timeout: 30_000 });
  await win.getByRole('button', { name: 'Maximizar' }).click();
  await sleep(700);
  const gap = await page.evaluate(() => document.querySelector('[data-window].is-max').getBoundingClientRect().left - document.querySelector('.jbd-side').getBoundingClientRect().right);
  check('a maximized window sits beside the sidebar, not under it', gap >= 0, `gap=${Math.round(gap)}px`);
  await shot(page, 'board-9-maximized.png');
  await win.getByRole('button', { name: 'Restaurar' }).click();

  await page.keyboard.press('Control+b');
  if ((await rail(page).count()) > 0) await rail(page).getByRole('button', { name: 'Recolher a lista de sessões' }).click();
  await waitFor(async () => (await rail(page).count()) === 0, 'folded');
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Sessões', exact: true }).click();
  await dialog(page).waitFor();
  await waitFor(async () => (await itemNames(dialog(page))).length === 6, 'the dialog lists them');
  check('Menu → Trabalho → Sessões shows the same list', (await itemNames(dialog(page))).includes('Blog no ar'));
  await sleep(700); // the window's opening animation
  await shot(page, 'board-6-dialog.png');
  await page.keyboard.press('Escape');

  await page.evaluate(() => window.jarbas.send({ type: 'mode_set', mode: 'system' }));
  const dock = await waitFor(() => pageOf(app, 'dock.html'), 'the dock', 60_000);
  await sleep(1500);
  await dock.getByRole('button', { name: 'Menu', exact: true }).click();
  await dock.getByRole('menuitem', { name: 'Sessões', exact: true }).click();
  const host = await waitFor(() => pageOf(app, 'dialogs.html'), 'the dialogs window', 30_000);
  await dialog(host).waitFor();
  await waitFor(async () => (await itemNames(dialog(host))).length >= 6, 'the list in system mode');
  check('system mode: the dock menu opens the same list in a window', (await itemNames(dialog(host))).includes('Blog no ar'));
  await sleep(700);
  await shot(host, 'board-10-system.png');
  await host.keyboard.press('Escape');
  await dock.evaluate(() => window.jarbas.send({ type: 'mode_set', mode: 'canvas' }));
  await waitFor(() => !pageOf(app, 'dock.html'), 'back to the canvas', 60_000);
  // system mode put the canvas window away: it is a new page now
  page = await waitFor(() => pageOf(app, 'index.html'), 'the canvas window', 60_000);
  await connected(page);

  await resize(app, 480, 800);
  await sleep(600);
  await shot(page, 'board-7-narrow-closed.png');
  await page.getByRole('button', { name: 'Sessões', exact: true }).click();
  await rail(page).waitFor();
  const width = await rail(page).evaluate((e) => e.getBoundingClientRect().width / window.innerWidth);
  check('in a narrow window the list is a full-width sheet', width > 0.9, width.toFixed(2));
  await shot(page, 'board-8-narrow-sheet.png');

  check("the other tools' files are byte-for-byte untouched", snapshot(home) === homeBefore);
  trackDaemon(dataDir);
  await app.close();

  // ---- "Primeiros passos": the offer comes with the Sessões step ----
  const firstDir = path.join(tmp, 'data-first');
  seedVoiceOnly(firstDir);
  app = await launch(firstDir);
  const tutorial = await mainWindow(app);
  await connected(tutorial);
  await waitFor(async () => (await dialog(tutorial).locator('h2').first().innerText()) === 'Primeiros passos', 'the first run', 30_000);
  await dialog(tutorial).getByRole('button', { name: 'Avançar' }).click();
  await dialog(tutorial).getByRole('button', { name: 'Avançar' }).click();
  await dialog(tutorial).getByRole('button', { name: 'Sim, conhecer todas (recomendado)' }).click();
  const offered = await reached(async () => (await dialog(tutorial).getByText('Encontrei 6 sessões').count()) === 1, 'the offer', 40_000);
  check('the first run offers to organize once the sessions are known', !!offered);
  await dialog(tutorial).getByRole('button', { name: 'Organizar com IA' }).scrollIntoViewIfNeeded();
  await sleep(700);
  await shot(tutorial, 'board-11-first-run.png');
  trackDaemon(firstDir);
  await app.close();

  // ---- 1500 indexed sessions: the list stays smooth ----
  const bigHome = path.join(tmp, 'home-big');
  const bigDir = path.join(tmp, 'data-big');
  seedVoiceSetupDone(bigDir);
  for (let n = 0; n < 1500; n++) {
    const cwd = path.join(root, `projeto-${n % 12}`);
    const dir = path.join(bigHome, '.claude', 'projects', encodeClaudeProjectDir(cwd));
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const id = `0f3c1b2a-7d4e-4a5b-9c6d-${String(n).padStart(12, '0')}`;
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), line({ type: 'user', sessionId: id, cwd, timestamp: '2026-10-01T12:00:00.000Z', message: { role: 'user', content: `Tarefa numero ${n} do projeto ${n % 12}` } }));
  }
  app = await launch(bigDir, bigHome);
  const big = await mainWindow(app);
  await connected(big);
  await resize(app, 1400, 850);
  if ((await rail(big).count()) === 0) await big.getByRole('button', { name: 'Sessões', exact: true }).click();
  await rail(big).getByRole('button', { name: 'Conhecer todas (recomendado)' }).click();
  const all = await reached(async () => (await rail(big).locator('.jbd-total').innerText()) === '1500', '1500 sessions', 90_000);
  check('1500 indexed sessions reach the list', !!all, await rail(big).locator('.jbd-total').innerText());
  await rail(big).getByRole('button', { name: 'Agora não' }).click();
  const frames = await big.evaluate(
    () =>
      new Promise((resolve) => {
        const el = document.querySelector('.jbd-scroll');
        const times = [];
        let last = 0;
        let drawn = 0;
        const step = (t) => {
          if (last) times.push(t - last);
          last = t;
          drawn = Math.max(drawn, el.querySelectorAll('[role="treeitem"]').length);
          // half of the frames scroll like a wheel, half jump like a dragged scrollbar
          el.scrollTop = times.length < 150 ? el.scrollTop + 60 : (el.scrollTop + 1900) % el.scrollHeight;
          if (times.length < 300) requestAnimationFrame(step);
          else {
            times.sort((a, b) => a - b);
            resolve({ median: times[150], p95: times[285], max: times[299], over50: times.filter((x) => x > 50).length, drawn });
          }
        };
        requestAnimationFrame(step);
      }),
  );
  const ms = (x) => `${x.toFixed(1)}ms`;
  check('scrolling 1500 sessions stays smooth', frames.p95 < 50 && frames.drawn < 80, `frame median=${ms(frames.median)} p95=${ms(frames.p95)} max=${ms(frames.max)} over50ms=${frames.over50}/300 rowsDrawn<=${frames.drawn}`);
  await shot(big, 'board-12-1500.png');
  trackDaemon(bigDir);
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  log('windows', app?.windows().map((p) => p.url().split('/').pop()).join(', '));
  log('app output (tail)', output.join('').slice(-4000));
} finally {
  try {
    const page = app?.windows()[0];
    if (page) await shot(page, 'board-final.png').catch(() => {});
  } catch {
    /* best effort */
  }
  await app?.close().catch(() => {});
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
  check('daemon exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  check('no tracked process left', !!dead, [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`).join(','));
  for (const [, p] of pids) forceKill(p);
}

const failed = results.filter((r) => !r.ok);
log(`run took ${Math.round((Date.now() - t0) / 1000)} s`);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
for (const d of [tmp, root]) {
  try {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    log('could not remove a temp dir', d, e instanceof Error ? e.message : e);
  }
}
process.exit(failed.length > 0 || exitCode ? 1 : 0);
