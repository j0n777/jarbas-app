// End-to-end check of Plan 3M-1: conversations, memory proposals, rotation and the Alma, with the scripted brain.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/memory-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir (never the real %APPDATA%), with
// JARBAS_TEST_BRAIN=scripted: a deterministic test brain that calls the daemon's real MCP tools (no model, no cost).
// Needs a display; not part of `pnpm test`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { canvasWindow } from './canvas-window.mjs';
import { seedEffects3d, seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-memory-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
// this suite looks at the CSS orb (jd-reactor): "Efeitos 3D" off; core3d-check.mjs covers the WebGL core
seedEffects3d(dataDir, 'desligado');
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
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  try {
    pids.set(`jarbasd-${launches}`, JSON.parse(fs.readFileSync(runtime, 'utf8')).pid);
  } catch {
    /* tracked best effort */
  }
}
const panel = (page) => page.locator('.jd-panel');
async function openPanel(page) {
  // A panel that was just closed stays mounted but inert (class is-closing) while it shrinks into the reactor: it accepts
  // no input, and it unmounts when the collapse ends. Wait for that to finish instead of typing into the dying panel.
  await waitFor(async () => (await page.locator('.jd-panel.is-closing').count()) === 0, 'panel collapse finished');
  if ((await panel(page).count()) === 1) return;
  await page.keyboard.press('Control+j');
  await waitFor(async () => (await panel(page).count()) === 1, 'conversation panel');
}
async function say(page, text) {
  await openPanel(page);
  const input = page.locator('.jd-input');
  await input.fill(text);
  await input.press('Enter');
}
const jarbasTexts = (page) => panel(page).locator('.jd-msg.jb').allInnerTexts();
async function waitAnswer(page, re, what) {
  await waitFor(async () => (await jarbasTexts(page)).some((t) => re.test(t)), what, 30_000);
}
const island = (page) => page.locator('[data-ui="island"]');
async function expandIsland(page) {
  await island(page).hover();
  await waitFor(async () => (await page.locator('[data-ui="island"].is-expanded').count()) === 1, 'island expanded');
}
// `name` is a Menu item; `tab` (optional) a tab of that item's dialog (Memória: Memórias | Alma | Vault | Reflexões)
async function openFromIsland(page, name, title, tab) {
  await expandIsland(page);
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
  if (tab) await page.getByRole('tab', { name: tab, exact: true }).click();
  await waitFor(async () => (await page.locator('[role="dialog"] h2').allInnerTexts()).includes(title), `${title} dialog`);
}
const captionNotice = (page) => page.locator('[data-ui="dock"] .jd-cap-notice');
async function search(page, q) {
  const box = page.getByRole('searchbox', { name: 'Buscar no histórico' });
  await box.fill(q);
  await box.press('Enter');
  const region = page.getByRole('region', { name: `Resultados da busca por ${q}` });
  await waitFor(async () => (await region.count()) === 1 && !(await region.innerText()).includes('buscando…'), `search "${q}"`);
  return region;
}

let app = await launch();
let exitCode = 0;
try {
  let page = await canvasWindow(app);
  await connected(page);
  log('connected');

  // The automatic memory is on by default (docs/wiki/memorias.md): a verifier checks the user's own words and saves without a
  // click. This suite is about the click path (proposal card, click-only approval, "confirmo N"), which is what runs when the
  // switch is off (Memórias → "Lembrar sozinho"), so turn it off there, by its real switch.
  const rpc = (req) =>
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
  const autoBefore = await rpc({ type: 'get_vault_settings' });
  check('the automatic memory is on by default', autoBefore.result?.memoriaAuto === 'automatica', JSON.stringify(autoBefore.result?.memoriaAuto));
  await openFromIsland(page, 'Memória', 'Memórias do Jarbas');
  await page.getByRole('switch', { name: 'Lembrar sozinho' }).click();
  await reached(async () => (await rpc({ type: 'get_vault_settings' })).result?.memoriaAuto === 'off', 'automatic memory switched off');
  check('switched off by its switch: proposals wait for the click', (await rpc({ type: 'get_vault_settings' })).result?.memoriaAuto === 'off');
  await page.keyboard.press('Escape');

  // ---- 1. the brain proposes a memory; nothing is stored before the user approves ----
  await say(page, 'lembre: Prefiro respostas curtas.');
  await waitAnswer(page, /proposta #1 aguardando aprovação do usuário/, 'proposal answer');
  check('user line shown once (optimistic + stored = one bubble)', (await panel(page).locator('.jd-msg.me', { hasText: 'lembre: Prefiro respostas curtas.' }).count()) === 1);
  await page.mouse.click(30, 300); // collapse the panel
  await expandIsland(page);
  const card = island(page).locator('.jm-proposal');
  await waitFor(async () => (await card.count()) === 1, 'proposal card in the island');
  check('island shows the proposed text and the reason', (await card.innerText()).includes('Prefiro respostas curtas.') && (await card.innerText()).includes('o usuário pediu para lembrar'));
  await page.screenshot({ path: path.join(shots, '3m-proposal-island.png') });
  const approve = card.getByRole('button', { name: 'Aprovar' });
  // A proposal without risk (this one was made on a clean turn) confirms from the keyboard too: no arming, no Enter-block
  // (Lote D, useArmedConfirm `risky`). The click-only rule stays for risky ones (untrusted context: unit-tested in
  // test/dialogs/memory-dialogs.test.tsx; the scripted brain cannot make one because a tainted turn proposes nothing).
  await approve.focus();
  await page.keyboard.press('Enter');
  // the resolved card shows "aprovada" for a moment and then goes away: wait for that phase itself
  check(
    'Enter on Aprovar approves a proposal without risk',
    await reached(async () => (await island(page).locator('.jm-proposal.is-aprovada').count()) === 1, 'proposal approved by Enter'),
    await island(page).locator('.jm-proposal').innerText().catch(() => '(no card)'),
  );

  await openFromIsland(page, 'Memória', 'Memórias do Jarbas');
  const dialog = page.locator('[role="dialog"]');
  check('the approved memory is listed', (await dialog.innerText()).includes('Prefiro respostas curtas.'));
  // malicious text written by the user stays text
  await dialog.getByRole('textbox', { name: 'Nova memória' }).fill('<img src=x onerror="window.__pwned=1">');
  await dialog.getByRole('button', { name: 'Adicionar' }).click();
  await waitFor(async () => (await dialog.innerText()).includes('<img src=x'), 'malicious memory listed as text');
  check('malicious memory text is not HTML', (await dialog.locator('img').count()) === 0 && (await page.evaluate(() => window.__pwned)) === undefined);
  await page.screenshot({ path: path.join(shots, '3m-memories-dialog.png') });
  await page.keyboard.press('Escape');

  // ---- 2. a proposal made after reading the history is not refused any more (the grounding check protects): it carries
  //         the untrusted-context warning, and as a risky card it is click-only (Enter never approves). The user refuses it. ----
  await say(page, 'leia e lembre: Gosto de café.');
  await waitAnswer(page, /proposta #2 aguardando aprovação do usuário/, 'tainted proposal');
  await page.mouse.click(30, 300);
  await expandIsland(page);
  const tainted = island(page).locator('.jm-proposal.is-pending');
  await waitFor(async () => (await tainted.count()) === 1, 'tainted proposal card');
  check('a proposal after reading the history shows the untrusted-context warning', (await tainted.locator('.jm-untrusted').count()) === 1, await tainted.innerText());
  await tainted.getByRole('button', { name: 'Aprovar' }).focus();
  await page.keyboard.press('Enter');
  await sleep(700);
  check('Enter on Aprovar does not approve a risky (untrusted-context) proposal', (await island(page).locator('.jm-proposal.is-pending').count()) === 1);
  await page.keyboard.press(' ');
  await sleep(300);
  check('Space on Aprovar does not approve it either', (await island(page).locator('.jm-proposal.is-pending').count()) === 1);
  await tainted.getByRole('button', { name: 'Recusar' }).click();
  await reached(async () => (await island(page).locator('.jm-proposal.is-pending').count()) === 0, 'tainted proposal refused');
  check('Recusar clears it without storing anything', (await island(page).locator('.jm-proposal.is-pending').count()) === 0);

  // ---- 3. typed "confirmo N": answered by the daemon, never a stored message, never sent to the brain ----
  await say(page, 'lembre: Uso Windows.');
  await waitAnswer(page, /proposta #3 aguardando/, 'second proposal');
  const jbBefore = (await jarbasTexts(page)).length;
  await say(page, 'confirmo 3');
  await reached(async () => (await panel(page).locator('.jd-sys', { hasText: 'proposta #3 aprovada' }).count()) === 1, 'typed confirmation notice');
  check('"confirmo 3" is answered with the daemon notice', (await panel(page).locator('.jd-sys', { hasText: 'proposta #3 aprovada' }).count()) === 1);
  await sleep(1500); // well past the scripted brain's think time: an answer would have arrived by now
  const jbAfter = await jarbasTexts(page);
  check(
    '"confirmo 3" never reaches the brain (no Jarbas answer to it)',
    jbAfter.length === jbBefore && !jbAfter.some((t) => t.includes('confirmo 3')),
    JSON.stringify(jbAfter.slice(jbBefore)),
  );
  check('the island holds no pending proposal after "confirmo 3"', (await island(page).locator('.jm-proposal.is-pending').count()) === 0);

  // ---- 3b. a real click approves (the same card, mouse path) ----
  await say(page, 'lembre: Moro em Porto Alegre.');
  await waitAnswer(page, /proposta #4 aguardando/, 'third proposal');
  await page.mouse.click(30, 300); // collapse the panel
  await expandIsland(page);
  const card3 = island(page).locator('.jm-proposal.is-pending');
  await waitFor(async () => (await card3.count()) === 1, 'third proposal card');
  await card3.getByRole('button', { name: 'Aprovar' }).click();
  check('a real click approves', await reached(async () => (await island(page).locator('.jm-proposal.is-aprovada').count()) === 1, 'third proposal approved'), await island(page).locator('.jm-proposal').allInnerTexts().then((t) => t.join(' | ')).catch(() => '(no card)'));

  // ---- 4. nova conversa: closing turn, summary on the divider; the caption notice clears; nothing doubles ----
  await openPanel(page);
  await reached(async () => (await page.locator('[data-ui="dock"] .jd-reactor').getAttribute('data-state')) === 'idle', 'idle before rotation', 10_000);
  const msgsBefore = await panel(page).locator('.jd-msg').count();
  const dividersBefore = await panel(page).locator('.jd-divider').count();
  await page.getByRole('button', { name: 'Nova conversa' }).click();
  await page.getByRole('button', { name: 'Começar nova conversa' }).click();
  let sawNotice = false;
  await waitFor(
    async () => {
      if (!sawNotice && (await captionNotice(page).allInnerTexts()).some((t) => t.includes('organizando a memória'))) sawNotice = true;
      return (await panel(page).locator('.jd-divider').count()) > dividersBefore;
    },
    'divider',
    30_000,
  );
  check('the caption said "organizando a memória…" during the rotation', sawNotice);
  await reached(async () => (await captionNotice(page).count()) === 0, 'caption notice cleared', 10_000);
  await sleep(1000); // let any late history reload / replay land before counting
  check(
    'after the rotation the caption "organizando a memória…" clears',
    (await captionNotice(page).count()) === 0 && !(await page.locator('[data-ui="dock"]').innerText()).includes('organizando a memória'),
    await page.locator('[data-ui="dock"] .jd-cap').innerText().catch(() => ''),
  );
  const msgsAfter = await panel(page).locator('.jd-msg').count();
  check('the rotation does not duplicate messages', msgsAfter === msgsBefore, `${msgsBefore} -> ${msgsAfter}`);
  check('exactly one new divider', (await panel(page).locator('.jd-divider').count()) === dividersBefore + 1);
  await panel(page).locator('.jd-divider summary').last().click();
  check('the divider holds the fixed-model summary', (await panel(page).locator('.jd-divider').last().innerText()).includes('Objetivo:'));
  await page.screenshot({ path: path.join(shots, '3m-divider.png') });

  // ---- 5. the next conversation opens with the pack: approved memories only ----
  await say(page, 'o que você lembra?');
  await waitAnswer(page, /^lembro:/, 'pack answer');
  const remembered = (await jarbasTexts(page)).find((t) => t.startsWith('lembro:')) ?? '';
  check('the new conversation got the approved memories', remembered.includes('Prefiro respostas curtas.') && remembered.includes('Uso Windows.'), remembered);
  check('the refused one is not a memory', !remembered.includes('café'), remembered);

  // ---- 6. literal search ----
  {
    const region = await search(page, 'cafe');
    check('search ignores accents and finds the message', (await region.innerText()).includes('leia e lembre: Gosto de café.'));
    await page.getByRole('button', { name: 'voltar à conversa' }).click();
  }

  // ---- 7. the Alma ----
  await openFromIsland(page, 'Memória', 'Alma do Jarbas', 'Alma');
  const soul = page.getByRole('textbox', { name: 'Alma do Jarbas' });
  await waitFor(async () => !(await soul.isDisabled()), 'alma loaded');
  await soul.fill('Fale como um mordomo.');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await waitFor(async () => (await page.getByRole('status').allInnerTexts()).includes('salvo'), 'alma saved');
  await page.keyboard.press('Escape');
  await openFromIsland(page, 'Memória', 'Alma do Jarbas', 'Alma');
  await reached(async () => (await page.getByRole('textbox', { name: 'Alma do Jarbas' }).inputValue()) === 'Fale como um mordomo.', 'alma persisted');
  {
    const v = await page.getByRole('textbox', { name: 'Alma do Jarbas' }).inputValue();
    check('the Alma is saved and reloaded', v === 'Fale como um mordomo.', JSON.stringify(v));
  }
  await page.keyboard.press('Escape');

  // ---- 8. restart: the history comes back from the daemon ----
  await app.close();
  await waitFor(async () => !fs.existsSync(runtime), 'daemon exit before restart', 15_000);
  app = await launch();
  page = await canvasWindow(app);
  await connected(page);
  await openPanel(page);
  await waitFor(async () => (await panel(page).locator('.jd-msg.me').allInnerTexts()).some((t) => t.includes('o que você lembra?')), 'history after restart');
  check('history visible after an app restart', (await panel(page).locator('.jd-divider').count()) > 0);
  {
    const mine = await panel(page).locator('.jd-msg.me').allInnerTexts();
    check('after the restart no "confirmo" line is in the history', !mine.some((t) => /confirmo/i.test(t)), JSON.stringify(mine));
    check('after the restart the history has no Jarbas answer to "confirmo"', !(await jarbasTexts(page)).some((t) => /confirmo/i.test(t)));
    const region = await search(page, 'confirmo');
    const t = await region.innerText();
    check('searching the stored history for "confirmo" finds nothing', t.includes('Nada encontrado.') && (await region.locator('.jd-hit').count()) === 0, t);
    await page.getByRole('button', { name: 'voltar à conversa' }).click();
  }
  await page.screenshot({ path: path.join(shots, '3m-history-after-restart.png') });

  // ---- 9. deleting all history keeps the memories ----
  await page.getByRole('button', { name: 'Mais ações' }).click();
  await page.getByRole('menuitem', { name: 'Apagar todo o histórico' }).click();
  await page.getByRole('button', { name: 'apagar' }).click();
  await reached(async () => (await panel(page).locator('.jd-msg').count()) === 0, 'history cleared');
  check('deleting all history empties the panel', (await panel(page).locator('.jd-msg').count()) === 0 && (await panel(page).locator('.jd-divider').count()) === 0);
  await openFromIsland(page, 'Memória', 'Memórias do Jarbas');
  const after = await page.locator('[role="dialog"]').innerText();
  check('memories survive deleting the history', after.includes('Prefiro respostas curtas.') && after.includes('Uso Windows.'));
  await page.keyboard.press('Escape');
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
  check('daemon exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  const left = [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`);
  check('no tracked process left (electron and jarbasd, both runs)', !!dead, left.join(',') || [...pids].map(([l, p]) => `${l}:${p}`).join(' '));
  for (const [, p] of pids) forceKill(p); // hygiene: never leave anything behind, even after a failure
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
