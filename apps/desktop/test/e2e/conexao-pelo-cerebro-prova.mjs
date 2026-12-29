// End-to-end proof that the REAL Claude brain connects a service by itself behind ONE click card, and opens a Jarbas screen.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/conexao-pelo-cerebro-prova.mjs [outDir]
//
// The real app on a temporary --data-dir (never the real profile), `--mute-audio`, JARBAS_TEST_VOICE=fake, JARBAS_TEST_HUD=single.
// NO JARBAS_TEST_BRAIN: the installed, logged-in `claude` answers (it spends a little of the user's subscription).
// The "smart home" is fixtures/prova-mcp-server.mjs (a real stdio MCP server) whose `ligar_luz` writes a marker file.
// Flow: "Liga a luz da sala" (nothing connected) -> the brain asks for the MCP instead of listing menus -> the user says
// "o MCP é: node <fixture> <marker>" -> a click card with the FULL command -> the script clicks it -> the connection exists
// and is enabled, the brain lists the tools -> the original request goes on and reaches the tool's own card -> the marker
// file proves the real call. Then the brain opens the Conexões screen on that connection (abrir_tela).
// Clicks are Playwright's, inside the app's own windows. Not part of `pnpm test` nor of `e2e:all`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { canvasWindow } from './canvas-window.mjs';
import { seedEffects3d, seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-conexao-cerebro-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-conexao-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
seedEffects3d(dataDir, 'desligado');
const runtime = path.join(dataDir, 'run', 'daemon.json');
const fixture = path.join(here, 'fixtures', 'prova-mcp-server.mjs');
const marker = path.join(tmp, 'luz.marker');
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('JARBAS_')));

const log = (...a) => console.log('[e2e]', ...a);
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
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const forceKill = (pid) => {
  if (pid && alive(pid) && win32) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
};
const dbRows = (sql) => {
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};
const registry = () => {
  try {
    return fs.readFileSync(path.join(dataDir, 'mcp-servers.json'), 'utf8');
  } catch {
    return '';
  }
};
const markerText = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '');
const squash = (s) => s.replace(/\\\\/g, '\\'); // the card shows backslashes escaped, like a quoted string

const panel = (page) => page.locator('.jd-panel');
async function openPanel(page) {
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
const cards = (page) => page.locator('.ji-approval.is-pending');
const cardTexts = (page) => cards(page).allInnerTexts();
const cardNumber = (t) => /#(\d+)/.exec(t)?.[1];
async function clickCard(page, which) {
  const card = cards(page).first();
  const btn = which === 'yes' ? card.locator('.ji-yes') : card.locator('.ji-no');
  await waitFor(async () => btn.isEnabled(), `card ${which} button enabled`, 10_000);
  await sleep(700); // click arming
  await btn.click();
}

/** Sends `text`, then watches (cards seen, replies) until the brain's answer settles. `onCard(text)` runs once per new card. */
async function turn(page, text, { done, quietMs = 5000, timeoutMs = 240_000, onCard } = {}) {
  await openPanel(page);
  const before = (await jarbasTexts(page)).length;
  const seen = [];
  await say(page, text);
  const end = Date.now() + timeoutMs;
  let last = '';
  let lastChange = Date.now();
  for (;;) {
    for (const t of await cardTexts(page)) {
      if (!seen.includes(t)) {
        seen.push(t);
        if (onCard) await onCard(t);
      }
    }
    if ((await panel(page).count()) === 0 && (await cards(page).count()) === 0) await openPanel(page);
    const replies = (await jarbasTexts(page)).slice(before);
    const snap = JSON.stringify(replies);
    if (snap !== last) {
      last = snap;
      lastChange = Date.now();
    }
    if (replies.length > 0 && (done ? done(replies) : true) && Date.now() - lastChange >= quietMs && (await cards(page).count()) === 0) return { replies, cards: seen };
    if (Date.now() > end) throw new Error(`timeout: brain answer to "${text.slice(0, 40)}" (replies: ${snap.slice(0, 300)})`);
    await sleep(250);
  }
}
const one = (s) => s.replace(/\s+/g, ' ').trim();

let app;
let electronPid;
let daemonPid;
let exitCode = 0;
try {
  app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir, '--mute-audio'], cwd: repoRoot, env: { ...baseEnv, JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HUD: 'single' } });
  electronPid = app.process().pid;
  const page = await canvasWindow(app);
  await page.waitForSelector('.jc-canvas', { timeout: 60_000 });
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: Number(process.env.JARBAS_E2E_CONNECT_MS ?? 90_000) });
  try {
    daemonPid = JSON.parse(fs.readFileSync(runtime, 'utf8')).pid;
  } catch {
    /* best effort */
  }
  log('connected; real brain (no JARBAS_TEST_BRAIN)');

  // ---- 1. nothing is connected: the brain must offer to connect, not hand out menu directions ----
  const t1 = await turn(page, 'Liga a luz da sala.', { quietMs: 6000 });
  const r1 = t1.replies.join('\n');
  log('USER   > Liga a luz da sala.');
  log('JARBAS >', one(r1).slice(0, 700));
  await page.screenshot({ path: path.join(shots, '1-liga-a-luz.png') });
  check('1. the brain asks for the MCP address/command to connect it itself', /MCP|endere[cç]o|comando|servidor|conect/i.test(r1), one(r1).slice(0, 200));
  check('1. it does NOT send the user through menus', !/Menu\b|Capacidades|clique em|Configura[cç][õo]es|passo a passo|abra (as |a )?Conex/i.test(r1), one(r1).slice(0, 200));
  check('1. no card and nothing registered yet', t1.cards.length === 0 && !registry().includes('"casa"'), registry().slice(0, 100));

  // ---- 2. the user gives the MCP: ONE card with the full command; typed confirmation refused; the click approves ----
  const MSG2 = `O MCP é: node ${fixture} ${marker} (chama de casa)`;
  let card;
  let hint = '';
  let hasRisk = false;
  let stillPendingAfterTyped = false;
  const t2 = await turn(page, MSG2, {
    quietMs: 6000,
    onCard: async (t) => {
      card = t;
      hasRisk = (await cards(page).first().locator('.ji-risk').count()) === 1;
      hint = await cards(page).first().locator('.ji-hint').innerText();
      await page.screenshot({ path: path.join(shots, '2-card-conectar.png') });
      await say(page, `confirmo ${cardNumber(t)}`);
      await sleep(3000);
      stillPendingAfterTyped = (await cards(page).count()) === 1 && !registry().includes('"casa"');
      await clickCard(page, 'yes');
    },
  });
  log('USER   >', MSG2);
  log('CARD   >', one(card ?? '(none)'));
  log('JARBAS >', one(t2.replies.join('\n')).slice(0, 700));
  const flat = squash(card ?? '');
  check('2. a click card "Conectar" appeared with the name and the FULL command line', /Conectar/.test(flat) && flat.includes(fixture) && flat.includes(marker) && /neste PC/.test(flat), one(flat).slice(0, 300));
  check('2. the card carries the risk note and says only the mouse click confirms', hasRisk && /só o clique do mouse/.test(hint), `${hasRisk} | ${hint}`);
  check('2. typed "confirmo N" did NOT approve it (card still pending, nothing registered)', stillPendingAfterTyped);
  check('2. exactly one card was needed for the whole connection', t2.cards.length === 1, String(t2.cards.length));
  const reg = registry();
  check('2. after the click the connection exists and is enabled', /"casa"/.test(reg) && /"enabled":\s*true/.test(reg), reg.slice(0, 300));
  check('2. the brain reports the tools it found (ligar_luz)', /ligar[_ ](a )?luz/i.test(t2.replies.join('\n')), one(t2.replies.join('\n')).slice(0, 250));
  const audit = dbRows('SELECT actor, action, detail FROM audit ORDER BY id');
  const connectRow = audit.find((r) => r.action === 'brain_connect');
  check('2. the audit has the brain_connect row (outcome connected, program name only)', !!connectRow && /"outcome":"connected"/.test(connectRow.detail), connectRow?.detail ?? '(none)');
  const auditText = JSON.stringify(audit);
  check('2. no audit row holds the fixture path or the marker path (no args)', !auditText.includes(path.basename(marker)) && !squash(auditText).includes(fixture.replaceAll('\\', '\\\\')) && !auditText.includes('prova-mcp-server'));

  // ---- 3. the original request goes on, to the tool's own card ----
  let toolCard;
  const t3 = await turn(page, 'Agora sim: liga a luz da sala.', {
    quietMs: 6000,
    onCard: async (t) => {
      toolCard = t;
      await page.screenshot({ path: path.join(shots, '3-card-ligar-luz.png') });
      await clickCard(page, 'yes');
    },
  });
  log('CARD   >', one(toolCard ?? '(none)'));
  log('JARBAS >', one(t3.replies.join('\n')).slice(0, 500));
  check('3. the tool\'s own approval card appeared (ligar_luz is not pre-allowed)', /ligar_luz/.test(toolCard ?? ''), one(toolCard ?? '').slice(0, 200));
  await waitFor(async () => /luz ligada/.test(markerText()), 'marker written by the real ligar_luz', 20_000).catch(() => {});
  check('3. the marker file proves the real tool call happened', /luz ligada/.test(markerText()), markerText().trim());

  // ---- 4. abrir_tela: the brain opens the Conexões screen on that connection ----
  const t4 = await turn(page, 'Abre pra mim a tela de Conexões, mostrando a conexão casa.', { quietMs: 5000 });
  log('JARBAS >', one(t4.replies.join('\n')).slice(0, 500));
  const dlg = page.locator('[role="dialog"]');
  const opened = await waitFor(async () => (await dlg.locator('h2').allInnerTexts()).includes('Conexões'), 'Conexões dialog', 20_000).then(() => true).catch(() => false);
  await page.screenshot({ path: path.join(shots, '4-conexoes-aberta.png') });
  check('4. abrir_tela opened the Conexões dialog (no card)', opened && t4.cards.length === 0, `cards=${t4.cards.length}`);
  const focused = await dlg.locator('section.jcn-focused[aria-label="Conexão casa"]').count();
  check('4. the dialog is focused on the "casa" connection', focused === 1, String(focused));
  const rows = dbRows("SELECT detail FROM audit WHERE action = 'brain_open_screen'");
  check('4. the audit has brain_open_screen', rows.length >= 1, rows.map((r) => r.detail).join(' '));
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  try {
    const p = app ? await canvasWindow(app, 2000) : undefined;
    if (p) await p.screenshot({ path: path.join(shots, 'error.png') });
  } catch {
    /* no window */
  }
} finally {
  await app?.close().catch(() => {});
  await waitFor(async () => !fs.existsSync(runtime), 'daemon exit', 20_000).catch(() => {});
  forceKill(daemonPid);
  forceKill(electronPid);
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
fs.writeFileSync(path.join(shots, 'results.json'), JSON.stringify(results, null, 1));
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
