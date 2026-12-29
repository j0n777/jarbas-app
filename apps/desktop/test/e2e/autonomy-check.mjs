// End-to-end check of Plan 3M-3: autonomy levels, the destructive classifier and typed confirmations, with the scripted brain.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/autonomy-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir (never the real %APPDATA%), a real
// shell, JARBAS_TEST_BRAIN=scripted (a deterministic test brain calling the daemon's real MCP tools: no model, no cost).
// The native folder picker and the native "Liberar mesmo assim" confirmation are stubbed from the test through
// Playwright's main-process `app.evaluate` (nothing in the app's code changes). Needs a display; not part of `pnpm test`.
import assert from 'node:assert/strict';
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
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-autonomy-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const projectDir = path.join(tmp, 'proj');
const victim = path.join(projectDir, 'x');
fs.mkdirSync(victim, { recursive: true });
fs.writeFileSync(path.join(victim, 'a.txt'), 'apague-me\n');
const runtime = path.join(dataDir, 'run', 'daemon.json');
// The brief's form was relative (`Remove-Item -Recurse -Force x` / `rm -rf x`); the absolute, quoted temp path makes sure
// the command can only ever hit this test's own folder, whatever the shell's working directory turns out to be.
const DELETE = win32 ? `Remove-Item -Recurse -Force "${victim}"` : `rm -rf "${victim}"`;
/** The bridge refuses further native confirmations for this long after one is refused (AUTONOMY_COOLDOWN_MS + margin). */
const COOLDOWN_WAIT_MS = 10_500;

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
/** Like waitFor, but a timeout is a false result (for checks that assert the awaited state themselves). */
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

const pids = new Map(); // label -> pid
let launches = 0;
async function launch() {
  const a = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dataDir],
    cwd: repoRoot,
    env: { ...process.env, JARBAS_TEST_BRAIN: 'scripted' },
  });
  pids.set(`electron-${++launches}`, a.process().pid);
  return a;
}
async function connected(page) {
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: Number(process.env.JARBAS_E2E_CONNECT_MS ?? 60_000) });
  try {
    pids.set(`jarbasd-${launches}`, JSON.parse(fs.readFileSync(runtime, 'utf8')).pid);
  } catch {
    /* tracked best effort */
  }
}
/** A daemon request through the renderer's own channel (answers come back as `response`). */
const request = (page, req) =>
  page.evaluate(
    (r) =>
      new Promise((resolve) => {
        const id = `e2e:${Math.random().toString(36).slice(2)}`;
        const off = window.jarbas.on((m) => {
          if (m.type === 'response' && m.id === id) {
            off();
            resolve(m);
          }
        });
        window.jarbas.send({ type: 'request', id, req: r });
      }),
    req,
  );
/** Test-only: the native folder picker (main) returns `folder`. */
const stubFolder = (app, folder) =>
  app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
  }, folder);
/**
 * Test-only: the native "Liberar mesmo assim" dialog (main's own confirmAutonomy calls dialog.showMessageBox) answers
 * `response` (1 = liberar, 0 = cancelar); the calls are counted from zero.
 */
const stubNativeConfirm = (app, response) =>
  app.evaluate(({ dialog }, r) => {
    globalThis.__nativeConfirms = 0;
    dialog.showMessageBox = async () => {
      globalThis.__nativeConfirms++;
      return { response: r, checkboxChecked: false };
    };
  }, response);
const nativeConfirms = (app) => app.evaluate(() => globalThis.__nativeConfirms ?? 0);
const panel = (page) => page.locator('.jd-panel');
async function openPanel(page) {
  // a panel still collapsing (".is-closing", inert) is not open: let it go first, or it vanishes under the next fill
  await waitFor(async () => (await page.locator('.jd-panel.is-closing').count()) === 0, 'panel collapsed');
  if ((await panel(page).count()) === 0) {
    await page.keyboard.press('Control+j');
    await waitFor(async () => (await page.locator('.jd-panel:not(.is-closing)').count()) === 1, 'conversation panel');
  }
}
async function say(page, text) {
  await openPanel(page);
  const input = page.locator('.jd-input');
  await input.fill(text);
  await input.press('Enter');
}
const jarbasTexts = (page) => panel(page).locator('.jd-msg.jb').allInnerTexts();
const island = (page) => page.locator('[data-ui="island"]');
async function expandIsland(page) {
  await island(page).hover();
  await waitFor(async () => (await page.locator('[data-ui="island"].is-expanded').count()) === 1, 'island expanded');
}
const dialog = (page) => page.locator('[role="dialog"][aria-modal="true"]');
async function openAutonomy(page) {
  await page.mouse.click(30, 300);
  await expandIsland(page);
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Autonomia', exact: true }).click();
  await waitFor(async () => (await dialog(page).locator('h2').innerText()) === 'Autonomia', 'autonomy dialog');
}
const levels = async (page) => (await request(page, { type: 'get_autonomy' })).result;
const shot = (page, name) => page.screenshot({ path: path.join(shots, name) });
/** The visible text of a window's terminal, one entry per row (non-breaking spaces normalized, trailing spaces cut). */
const termRows = async (win) => (await win.locator('.xterm-rows').innerText()).split('\n').map((l) => l.replace(/ /g, ' ').trimEnd());

let app;
let exitCode = 0;
let projectRoot = '';
try {
  app = await launch();
  let page = await canvasWindow(app);
  await connected(page);
  log('connected');

  // ---- 1. register the project through the dialog (picker stubbed in main) ----
  {
    const d = dialog(page);
    // (The daemon already registers default projects, so "Nova sessão" has no "Registrar projeto" shortcut: Menu → Projetos.)
    await page.mouse.click(200, 400); // focus the canvas
    await expandIsland(page);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Projetos', exact: true }).click();
    await waitFor(async () => (await d.locator('h2').innerText()) === 'Projetos', 'projects list');
    await d.getByRole('button', { name: 'Adicionar projeto' }).click();
    await waitFor(async () => (await d.locator('h2').innerText()) === 'Registrar projeto', 'register dialog');
    await stubFolder(app, projectDir);
    await d.getByRole('button', { name: /Escolher pasta/ }).click();
    await waitFor(async () => (await d.locator('.jdlg-path').count()) === 1, 'picked path shown');
    await d.getByLabel('Nome').fill('e2e');
    await d.getByRole('button', { name: 'Registrar' }).click();
    await reached(async () => (await d.getByText('Projeto registrado', { exact: false }).count()) === 1, 'registered', 10_000);
    await shot(page, '3m3-registered.png');
    await page.keyboard.press('Escape');
    await waitFor(async () => (await d.count()) === 0, 'register dialog closed');
    projectRoot = (await request(page, { type: 'list_projects' })).result.find((p) => p.name === 'e2e')?.root ?? '';
    check('project registered', projectRoot !== '', projectRoot);
  }

  // ---- 1b. a project lowered to Perguntar under the default (Automático, 17/11): the island chip shows it, without a warning ----
  {
    check('(control) no autonomy chip at the default level without overrides', (await island(page).locator('.ji-autonomy').count()) === 0);
    await openAutonomy(page);
    await dialog(page).getByRole('combobox', { name: 'Nível de e2e' }).selectOption('perguntar');
    await reached(async () => (await levels(page)).projects[projectRoot] === 'perguntar', 'project perguntar', 10_000);
    await page.keyboard.press('Escape');
    await waitFor(async () => (await dialog(page).count()) === 0, 'autonomy dialog closed (perguntar)');
    const chip = island(page).locator('.ji-autonomy');
    const shown = await reached(async () => (await chip.count()) === 1, 'island chip (perguntar)', 5_000);
    const text = await chip.innerText().catch(() => '(none)');
    const aria = (await chip.getAttribute('aria-label').catch(() => '')) ?? '';
    check(
      'a project in Perguntar under the default "Automático" shows the chip "⚙ Automático" (below the default, no ⚠)',
      !!shown && text === '⚙ Automático' && aria.includes('1 projeto abaixo do padrão'),
      `${text} | ${aria}`,
    );
    // back to following the default, as the rest of the script expects
    await openAutonomy(page);
    await dialog(page).getByRole('combobox', { name: 'Nível de e2e' }).selectOption({ label: 'Seguir o padrão (Automático)' });
    await reached(async () => (await levels(page)).projects[projectRoot] === undefined, 'project follows again', 10_000);
    await page.keyboard.press('Escape');
    await waitFor(async () => (await dialog(page).count()) === 0, 'autonomy dialog closed (follow)');
    check('following the default again hides the chip', !!(await reached(async () => (await island(page).locator('.ji-autonomy').count()) === 0, 'chip gone', 5_000)));
  }

  // ---- 2. raising to Autônomo total: warning, real click, native confirmation ----
  await openAutonomy(page);
  const projectSelect = dialog(page).getByRole('combobox', { name: 'Nível de e2e' });
  await projectSelect.selectOption('autonomo_total');
  const warning = dialog(page).getByRole('group', { name: 'Aviso de risco' });
  check('choosing Autônomo total shows the risk warning', (await warning.count()) === 1);
  check('the warning is in view and takes the place of the level cards', (await warning.getByRole('listitem').first().isVisible()) && (await dialog(page).locator('.ja-level').count()) === 0);
  await shot(page, '3m3-risk-warning.png');
  // Keyboard Enter on the button: no native dialog is even asked for (stub answering "liberar" so a call would raise).
  await stubNativeConfirm(app, 1);
  await warning.getByRole('button', { name: 'Liberar mesmo assim' }).focus();
  {
    const focused = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
    check('"Liberar mesmo assim" has the keyboard focus before Enter', focused === 'Liberar mesmo assim', focused);
  }
  await page.keyboard.press('Enter');
  await sleep(800);
  {
    const asked = await nativeConfirms(app);
    const lv = (await levels(page)).projects[projectRoot];
    check('Enter on "Liberar mesmo assim" does not raise the level (no native dialog)', asked === 0 && lv === undefined, `native ${asked}, level ${lv}`);
  }
  await stubNativeConfirm(app, 0);
  await warning.getByRole('button', { name: 'Liberar mesmo assim' }).click();
  await reached(async () => (await nativeConfirms(app)) === 1, 'native confirmation asked', 5_000);
  await sleep(500);
  {
    const asked = await nativeConfirms(app);
    const lv = (await levels(page)).projects[projectRoot];
    check('the native dialog answered "Cancelar": not raised', asked === 1 && lv === undefined, `native ${asked}, level ${lv}`);
  }
  await shot(page, '3m3-native-cancelled.png');
  // The bridge refuses any native ask for 10 s after a refusal (no dialog spam): wait it out before the real release.
  await sleep(COOLDOWN_WAIT_MS);
  await projectSelect.selectOption('autonomo_total');
  await stubNativeConfirm(app, 1);
  await dialog(page).getByRole('group', { name: 'Aviso de risco' }).getByRole('button', { name: 'Liberar mesmo assim' }).click();
  await reached(async () => (await levels(page)).projects[projectRoot] === 'autonomo_total', 'raised', 10_000);
  check(
    'a real click plus the native confirmation raise the level',
    (await nativeConfirms(app)) === 1 && (await levels(page)).projects[projectRoot] === 'autonomo_total',
    `native ${await nativeConfirms(app)}`,
  );
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog(page).count()) === 0, 'autonomy dialog closed');
  await reached(async () => (await island(page).locator('.ji-autonomy').innerText().catch(() => '')).includes('1 em Autônomo total'), 'island warning', 5_000);
  {
    const chip = await island(page).locator('.ji-autonomy').innerText().catch(() => '');
    check('the island warns about the project in Autônomo total', chip.includes('⚠ 1 em Autônomo total'), chip);
  }
  await shot(page, '3m3-island-total.png');

  // ---- 3. a safe command runs without asking; the window bar shows the level ----
  await say(page, `no shell: echo ok @ ${projectDir}`);
  await waitFor(async () => (await jarbasTexts(page)).some((t) => t === 'shell: texto enviado'), 'safe command sent', 30_000);
  {
    const shell = page.locator('.jw', { has: page.locator('.xterm-rows') }).first();
    const echoed = await reached(async () => (await shell.count()) === 1 && (await termRows(shell)).some((l) => l.trim() === 'ok'), 'echo output', 20_000);
    check('the safe command ran in the shell ("ok" printed)', !!echoed);
  }
  await page.mouse.click(30, 300);
  await expandIsland(page);
  check('no confirmation card for the safe command (island expanded)', (await island(page).locator('.ji-approval').count()) === 0);
  await reached(async () => (await page.locator('.jw .jw-autonomy').count()) >= 1, 'window bar chip', 10_000);
  {
    const chip = await page.locator('.jw .jw-autonomy').first().innerText().catch(() => '');
    check('the shell window bar shows "Autônomo total"', chip === 'Autônomo total', chip);
  }
  await shot(page, '3m3-window-level.png');

  // ---- 4. a destructive command: numbered card with the risk sentences; typed text (both forms) is refused; only the click runs it ----
  await say(page, `no shell: ${DELETE} @ ${projectDir}`);
  await page.mouse.click(30, 300);
  await expandIsland(page);
  const card = island(page).locator('.ji-approval.is-pending');
  await waitFor(async () => (await card.count()) === 1, 'destructive card', 30_000);
  const head = await card.locator('.ji-approval-head').innerText();
  const n = Number(/#(\d+)/.exec(head)?.[1] ?? 'NaN');
  check('the card shows its number', Number.isInteger(n) && n > 0, head);
  {
    const risk = await card.locator('.ji-risk').innerText().catch(() => '');
    check('the card says "⚠ destrutivo"', risk.startsWith('⚠ destrutivo'), risk);
    // the classifier's own sentences: what it does and what can happen (deterministic), then the hint without a typed form
    check('the card says what the command does', /O que faz:\s*Apaga a pasta `[^`]*x` e tudo dentro, sem lixeira\./.test(risk), risk);
    check('the card says what can happen', /O que pode acontecer:\s*\S/.test(risk), risk);
    const hint = await card.locator('.ji-hint').innerText();
    check('the card offers the click only (no "confirmo")', /só o clique/.test(hint) && !/confirmo/i.test(hint), hint);
    check('the card shows the session folder', (await card.locator('.ji-folder').innerText().catch(() => '')).includes(path.basename(projectDir)));
  }
  await shot(page, '3m3-destructive-card.png');
  // Measure the Jarbas messages with the panel open (the click on the canvas above may have closed it).
  await openPanel(page);
  const jbBefore = (await jarbasTexts(page)).length;
  await say(page, `confirmo ${n}`);
  // the short form's notice is the fixed "pedido destrutivo: só pelo clique no cartão" (DESTRUCTIVE_CLICK_ONLY); the old long form's, "só é liberado pelo clique…"
  await reached(async () => (await panel(page).locator('.jd-sys', { hasText: 'só pelo clique no cartão' }).count()) === 1, 'click notice', 10_000);
  check('"confirmo N" is refused with a notice pointing to the button', (await panel(page).locator('.jd-sys', { hasText: 'só pelo clique no cartão' }).count()) === 1);
  await say(page, `confirmo ${n} destrutivo`);
  await reached(async () => (await panel(page).locator('.jd-sys', { hasText: 'só é liberado pelo clique' }).count()) === 1, 'old long form notice', 10_000);
  check('"confirmo N destrutivo" is refused: it no longer exists', (await panel(page).locator('.jd-sys', { hasText: 'só é liberado pelo clique' }).count()) === 1);
  await sleep(800);
  check('nothing was deleted by typed text', fs.existsSync(victim));
  await expandIsland(page);
  {
    const still = island(page).locator('.ji-approval.is-pending');
    const head2 = (await still.count()) === 1 ? await still.locator('.ji-approval-head').innerText() : '';
    check('the card is still pending after the typed forms', head2.includes(`#${n}`), head2);
  }
  await shot(page, '3m3-short-form.png');
  // the real click on the card's button runs it (a trusted pointer click after the arming pause)
  await sleep(600);
  await island(page).locator('.ji-approval.is-pending .ji-yes').click();
  await reached(async () => !fs.existsSync(victim), 'x deleted', 20_000);
  check('the click on Confirmar runs the command (x is gone)', !fs.existsSync(victim));
  await openPanel(page);
  // The one new Jarbas message is the brain's own closing line for the now-approved delete; nothing answers "confirmo".
  await reached(async () => (await jarbasTexts(page)).length > jbBefore, 'closing line of the approved command', 10_000);
  await sleep(1500);
  const fresh = (await jarbasTexts(page)).slice(jbBefore);
  check(
    'no Jarbas answer to a "confirmo" line (exactly one new message: the command\'s own)',
    fresh.length === 1 && !fresh.some((t) => /confirmo/i.test(t)),
    JSON.stringify(fresh),
  );
  await shot(page, '3m3-deleted.png');

  // ---- 5. lowering needs no warning ----
  await openAutonomy(page);
  await stubNativeConfirm(app, 1);
  await dialog(page).getByRole('combobox', { name: 'Nível de e2e' }).selectOption('perguntar');
  await reached(async () => (await levels(page)).projects[projectRoot] === 'perguntar', 'lowered', 10_000);
  check(
    'lowering to Perguntar needs no warning',
    (await levels(page)).projects[projectRoot] === 'perguntar' &&
      (await dialog(page).getByRole('group', { name: 'Aviso de risco' }).count()) === 0 &&
      (await nativeConfirms(app)) === 0,
  );
  await shot(page, '3m3-lowered.png');
  await page.keyboard.press('Escape');

  // ---- 6. restart: the level stays; the history has no "confirmo" line ----
  await app.close();
  await waitFor(async () => !fs.existsSync(runtime), 'daemon exit before restart', 15_000);
  app = await launch();
  page = await canvasWindow(app);
  await connected(page);
  check('the level survives a restart', (await levels(page)).projects[projectRoot] === 'perguntar');
  await openAutonomy(page);
  {
    const shown = await dialog(page).getByRole('combobox', { name: 'Nível de e2e' }).inputValue();
    check('after the restart the dialog shows the project in Perguntar', shown === 'perguntar', shown);
  }
  await shot(page, '3m3-restarted.png');
  await page.keyboard.press('Escape');
  // Positive control first: a line that must be stored ("no shell: echo ok @ …") is found by the same search.
  const control = (await request(page, { type: 'search_messages', query: 'echo' })).result;
  check('the history search finds a stored line (control)', Array.isArray(control?.hits) && control.hits.length >= 1, `${control?.hits?.length} hits`);
  const history = (await request(page, { type: 'search_messages', query: 'confirmo' })).result;
  check('no "confirmo" line was stored in the history', Array.isArray(history?.hits) && history.hits.length === 0, JSON.stringify(history));
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app?.close().catch(() => {});
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
  check('daemon exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  const left = [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`);
  check('no tracked process left (electron and jarbasd, both runs)', !!dead, left.join(','));
  for (const [, p] of pids) forceKill(p);
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
} catch (e) {
  log('could not remove the temp dir', tmp, e instanceof Error ? e.message : e);
}
process.exit(failed.length > 0 || exitCode ? 1 : 0);
