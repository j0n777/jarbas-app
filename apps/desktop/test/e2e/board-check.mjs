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
// with F2 → the list as a dialog (Menu → Trabalho → Sessões) → the narrow window's sheet. The fake home is untouched.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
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
async function launch() {
  const a = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dataDir],
    cwd: repoRoot,
    env: { ...baseEnv, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HOME: home, JARBAS_TEST_AGENTS: 'fake' },
  });
  pids.set('electron', a.process().pid);
  return a;
}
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
  const page = await app.firstWindow();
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

  await page.keyboard.press('Control+b');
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

  await resize(app, 480, 800);
  await sleep(600);
  await shot(page, 'board-7-narrow-closed.png');
  await page.getByRole('button', { name: 'Sessões', exact: true }).click();
  await rail(page).waitFor();
  const width = await rail(page).evaluate((e) => e.getBoundingClientRect().width / window.innerWidth);
  check('in a narrow window the list is a full-width sheet', width > 0.9, width.toFixed(2));
  await shot(page, 'board-8-narrow-sheet.png');

  check("the other tools' files are byte-for-byte untouched", snapshot(home) === homeBefore);
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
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
