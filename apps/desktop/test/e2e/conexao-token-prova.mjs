// End-to-end proof of the CREDENTIAL path of "the brain connects a service": the server answers HTTP 401, the connection is kept OFF,
// the Conexões dialog opens on it, the user types the token THERE (never in the chat), and a tool of that server really runs.
//
//   pnpm --filter @jarbas/desktop exec electron-vite build && node apps/desktop/test/e2e/conexao-token-prova.mjs [outDir]
//
// The real app on a temporary --data-dir (never the real profile), `--mute-audio`, JARBAS_TEST_VOICE=fake, JARBAS_TEST_HUD=single.
// NO JARBAS_TEST_BRAIN: the installed, logged-in `claude` answers (it spends a little of the user's subscription).
// The "smart home" is fixtures/prova-mcp-http-server.mjs: a real Streamable-HTTP MCP server on 127.0.0.1 that answers 401 unless the request
// carries `Authorization: Bearer <token>`. The token is random, born in this script, passed to the fixture by environment, typed by
// Playwright into the dialog's own password field, and NEVER printed nor sent to the brain. Its `ligar_luz` writes a marker file.
// Flow: "Liga a luz da sala" -> the brain asks for the MCP -> the user gives the address only -> click card -> 401: the connection is
// registered OFF and the Conexões dialog opens on it, on the Authorization field -> the script types "Bearer <token>" there, saves, tests,
// enables -> "segue" -> the tool's own card -> click -> the marker file proves the real call.
// Clicks are Playwright's, inside the app's own windows. Not part of `pnpm test` nor of `e2e:all`.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-conexao-token-shots'));
fs.mkdirSync(shots, { recursive: true });

const TOKEN = randomBytes(24).toString('hex'); // never printed, never typed in the chat
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-token-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
seedEffects3d(dataDir, 'desligado');
const runtime = path.join(dataDir, 'run', 'daemon.json');
const fixture = path.join(here, 'fixtures', 'prova-mcp-http-server.mjs');
const portFile = path.join(tmp, 'fixture.port');
const statsFile = path.join(tmp, 'fixture.stats.json');
const marker = path.join(tmp, 'luz.marker');
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('JARBAS_')));

const redact = (s) => String(s).split(TOKEN).join('[TOKEN]');
const log = (...a) => console.log('[e2e]', ...a.map(redact));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail: redact(detail) });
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
  if (!pid || !alive(pid)) return;
  if (win32) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else process.kill(pid, 'SIGKILL');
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
const stats = () => {
  for (let i = 0; i < 5; i++) {
    try {
      return JSON.parse(fs.readFileSync(statsFile, 'utf8'));
    } catch {
      /* mid-write */
    }
  }
  return { unauthorized: -1, authorized: -1, toolsCall: -1 };
};
const walk = (dir) => {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
};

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
async function clickCard(page, which) {
  const card = cards(page).first();
  const btn = which === 'yes' ? card.locator('.ji-yes') : card.locator('.ji-no');
  await waitFor(async () => btn.isEnabled(), `card ${which} button enabled`, 10_000);
  const number = /#(\d+)/.exec(await card.innerText())?.[1];
  // a click that lands while the card re-renders (its countdown) can be lost: click again until THIS card (by number) is gone
  for (let attempt = 1; attempt <= 5; attempt++) {
    await sleep(attempt === 1 ? 700 : 1500); // click arming
    await btn.click({ timeout: 5000 }).catch(() => {});
    const gone = await waitFor(async () => (await cards(page).filter({ hasText: `#${number}` }).count()) === 0, 'card resolved', 4000).then(() => true).catch(() => false);
    if (gone) return;
    log(`card #${number}: still pending after click ${attempt}; clicking again`);
  }
}

/** Sends `text`, then watches (cards seen, replies) until the brain's answer settles. `onCard(text)` runs once per new card. */
async function turn(page, text, { done, quietMs = 5000, timeoutMs = 180_000, onCard } = {}) {
  await openPanel(page);
  const before = (await jarbasTexts(page)).length;
  const seen = [];
  const seenIds = new Set();
  await say(page, text);
  const end = Date.now() + timeoutMs;
  let last = '';
  let lastChange = Date.now();
  for (;;) {
    for (const t of await cardTexts(page)) {
      // a card is identified by its number: its countdown ("expira em 3:59") changes the text every second
      const id = /#(\d+)/.exec(t)?.[1] ?? t;
      if (!seenIds.has(id)) {
        seenIds.add(id);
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
let fixturePid;
let exitCode = 0;
let transcript = '';
try {
  // ---- the fake smart-home service: HTTP, 401 without the token ----
  const fx = spawn(process.execPath, [fixture, portFile, statsFile, marker], { env: { ...baseEnv, PROVA_HTTP_TOKEN: TOKEN }, stdio: 'ignore', windowsHide: true });
  fixturePid = fx.pid;
  const port = Number(await waitFor(() => (fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').trim() : ''), 'fixture port', 15_000));
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  log(`fixture listening on ${mcpUrl}`);
  const probe = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const probe2 = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' }, body: '{}' });
  check('0. the fixture answers HTTP 401 without a token and with a wrong one', probe.status === 401 && probe2.status === 401, `${probe.status}/${probe2.status}`);
  const s0 = stats();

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
  const dlg = page.locator('[role="dialog"]');

  // ---- 1. nothing is connected: the brain asks for the MCP ----
  const t1 = await turn(page, 'Liga a luz da sala.', { quietMs: 6000 });
  const r1 = t1.replies.join('\n');
  log('USER   > Liga a luz da sala.');
  log('JARBAS >', one(r1).slice(0, 600));
  await page.screenshot({ path: path.join(shots, '1-liga-a-luz.png') });
  check('1. the brain asks for the MCP address/command to connect it itself', /MCP|endere[cç]o|comando|servidor|conect/i.test(r1), one(r1).slice(0, 200));
  check('1. no card and nothing registered yet', t1.cards.length === 0 && !registry().includes('"casa"'), registry().slice(0, 100));

  // ---- 2. the user gives the ADDRESS only (no token); one click; the server answers 401 ----
  const MSG2 = `O MCP é: ${mcpUrl} (chama de casa)`;
  let card;
  const t2 = await turn(page, MSG2, {
    quietMs: 7000,
    onCard: async (t) => {
      card = t;
      await page.screenshot({ path: path.join(shots, '2-card-conectar.png') });
      await clickCard(page, 'yes');
    },
  });
  log('USER   >', MSG2);
  log('CARD   >', one(card ?? '(none)'));
  const r2 = t2.replies.join('\n');
  log('JARBAS >', one(r2).slice(0, 700));
  check('2. a click card "Conectar" appeared with the full address', /Conectar/.test(card ?? '') && (card ?? '').includes(mcpUrl), one(card ?? '').slice(0, 300));
  check('2. exactly one card was needed', t2.cards.length === 1, String(t2.cards.length));

  // the connection exists and is OFF, with an Authorization header slot (empty) and no value anywhere on disk
  const regText = registry();
  let casa;
  try {
    const j = JSON.parse(regText);
    const all = Array.isArray(j) ? j : (j.servers ?? Object.values(j));
    casa = (Array.isArray(all) ? all : Object.values(all)).find((x) => x && (x.id === 'casa' || x.name === 'casa'));
  } catch {
    /* fall through to the regex check */
  }
  const disabled = casa ? casa.enabled === false : /"casa"/.test(regText) && /"enabled":\s*false/.test(regText);
  check('2. the connection "casa" exists and is DISABLED (the server asked for a credential)', /"casa"/.test(regText) && disabled, regText.slice(0, 300));
  check('2. its header slot is Authorization (the daemon chose the name) and the registry file holds no value', /Authorization/.test(regText) && !regText.includes(TOKEN), regText.slice(0, 300));
  const s1 = stats();
  check('2. the fixture saw at least one 401 from the app, before any token was typed', s1.unauthorized > s0.unauthorized && s1.authorized === s0.authorized, `unauthorized ${s0.unauthorized} -> ${s1.unauthorized}; authorized ${s0.authorized} -> ${s1.authorized}`);
  const audit1 = dbRows('SELECT actor, action, detail FROM audit ORDER BY id');
  const connectRow = audit1.find((r) => r.action === 'brain_connect');
  check('2. the audit has brain_connect with outcome needs_secret (host only)', !!connectRow && /"outcome":"needs_secret"/.test(connectRow.detail) && /"host":"127\.0\.0\.1"/.test(connectRow.detail), connectRow?.detail ?? '(none)');

  // the dialog is open on that connection, on the credential field
  const opened = await waitFor(async () => (await dlg.locator('h2').allInnerTexts()).includes('Conexões'), 'Conexões dialog', 20_000).then(() => true).catch(() => false);
  await sleep(500);
  await page.screenshot({ path: path.join(shots, '3-conexoes-pede-token.png') });
  check('2. the Conexões dialog opened by itself (abrir_tela after the 401)', opened);
  const row = dlg.locator('section[aria-label="Conexão casa"]');
  const focusedRows = await dlg.locator('section.jcn-focused[aria-label="Conexão casa"]').count();
  check('2. the dialog is focused on the "casa" connection', focusedRows === 1, String(focusedRows));
  const field = row.getByLabel('Segredo Authorization');
  const visible = await field.isVisible().catch(() => false);
  const rowText = await row.innerText().catch(() => '');
  check('2. the credential field "Authorization" is visible and empty (vazio)', visible && /Authorization \(vazio\)/.test(rowText), one(rowText).slice(0, 200));
  const active = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName ?? '');
  log(`(info) active element when the dialog opened: ${active}`);
  check('2. the row shows the connection as off (desativada or faltam segredos)', /desativada|faltam segredos/.test(rowText), one(rowText).slice(0, 120));
  check('2. the brain tells the user to use the Conexões screen and does NOT ask for the token in the chat', /Conex[õo]es|tela/i.test(r2) && !/\b(me\s+(envie|mande|manda|passe|passa|diga|cole)|(envie|mande|cole|digite|passe)\s+(o\s+|seu\s+)?(token|credencial|senha)\s+(aqui|no chat|na conversa|pra mim|para mim))/i.test(r2), one(r2).slice(0, 300));

  // ---- 3. the token is typed in the DIALOG (never through the brain) ----
  await field.fill(`Bearer ${TOKEN}`);
  await row.getByRole('button', { name: 'Guardar' }).click(); // the only secret of this connection, so the only Guardar
  await waitFor(async () => (await row.innerText()).includes('Authorization (definido)'), 'Authorization defined', 20_000);
  const pageHtml = await page.content();
  const pageText = await page.evaluate(() => document.body.innerText);
  check('3. after saving the screen shows "definido" and never the token', !pageHtml.includes(TOKEN) && !pageText.includes(TOKEN));
  await page.screenshot({ path: path.join(shots, '4-token-guardado.png') });
  await row.getByRole('button', { name: 'Testar', exact: true }).click();
  await row.getByRole('checkbox', { name: /ligar_luz/ }).waitFor({ timeout: 40_000 });
  const toolNames = await row.locator('.jcn-tools li').allInnerTexts();
  check('3. Testar (with the token) lists the tool ligar_luz of the real server', toolNames.some((x) => x.includes('ligar_luz')), toolNames.map((t) => t.split('\n')[0]).join(' | '));
  await row.getByRole('button', { name: 'Ativar', exact: true }).click();
  await waitFor(async () => (await row.innerText()).includes('pronta'), 'connection ready', 20_000);
  await page.screenshot({ path: path.join(shots, '5-conexao-pronta.png') });
  const reg3 = registry();
  check('3. the connection is now enabled and ready (pronta)', /"enabled":\s*true/.test(reg3) && !reg3.includes(TOKEN), reg3.slice(0, 200));
  const s2 = stats();
  check('3. the fixture saw authorized requests (initialize/tools/list) with the token', s2.authorized > s1.authorized && s2.toolsList >= 1, `authorized ${s1.authorized} -> ${s2.authorized}; tools/list ${s2.toolsList}`);
  await sleep(700); // the change reaches the daemon (queued)
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dlg.count()) === 0, 'dialog closed');

  // ---- 4. "segue": the brain restarts on the new connection and the tool's own card appears ----
  let toolCard;
  const t4 = await turn(page, 'Pronto, colei lá na tela. Segue.', {
    quietMs: 7000,
    onCard: async (t) => {
      toolCard = t;
      await page.screenshot({ path: path.join(shots, '6-card-ligar-luz.png') });
      await clickCard(page, 'yes');
    },
  });
  log('USER   > Pronto, colei lá na tela. Segue.');
  log('CARD   >', one(toolCard ?? '(none)'));
  log('JARBAS >', one(t4.replies.join('\n')).slice(0, 500));
  check("4. the tool's own approval card appeared (ligar_luz is not pre-allowed)", /ligar_luz/.test(toolCard ?? ''), one(toolCard ?? '').slice(0, 200));
  await waitFor(async () => /luz ligada/.test(markerText()), 'marker written by the real ligar_luz', 20_000).catch(() => {});
  check('4. the marker file proves the real tool call happened', /luz ligada/.test(markerText()), markerText().trim());
  const s3 = stats();
  check('4. the fixture counted an authorized tools/call', s3.toolsCall >= 1, JSON.stringify(s3));
  await page.screenshot({ path: path.join(shots, '7-fim.png') });

  // ---- 5. the token is nowhere it must not be ----
  await openPanel(page);
  transcript = await panel(page).innerText();
  check('5. the chat transcript on screen does not hold the token', !transcript.includes(TOKEN));
  const audit = dbRows('SELECT actor, action, detail FROM audit ORDER BY id');
  check('5. no audit row holds the token', !JSON.stringify(audit).includes(TOKEN), `${audit.length} rows`);
  fs.writeFileSync(path.join(shots, 'audit-rows.json'), JSON.stringify(audit, null, 1));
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
  forceKill(fixturePid);
}

// ---- 5b. after quitting: the token is in no log, no database, no file of the data dir ----
try {
  const holders = [];
  for (const f of walk(dataDir)) {
    try {
      if (fs.readFileSync(f).includes(TOKEN)) holders.push(path.relative(dataDir, f));
    } catch {
      /* locked or vanished */
    }
  }
  const logs = walk(dataDir).filter((f) => /\.log$/i.test(f));
  check('5. the token is in no file of the data dir (daemon log, desktop log, sqlite, registry, state)', holders.length === 0, `${walk(dataDir).length} files scanned (${logs.length} logs); holders: ${holders.join(', ') || 'none'}`);
  const daemonLogs = logs.filter((f) => /jarbasd\.log/i.test(f));
  check('5. a daemon log exists and was scanned', daemonLogs.length >= 1, daemonLogs.map((f) => path.relative(dataDir, f)).join(', '));
} catch (e) {
  check('5. scan of the data dir', false, String(e));
}
fs.copyFileSync(statsFile, path.join(shots, 'fixture-stats.json'));

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
fs.writeFileSync(path.join(shots, 'results.json'), JSON.stringify(results, null, 1));
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
