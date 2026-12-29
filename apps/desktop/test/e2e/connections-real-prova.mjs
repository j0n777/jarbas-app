// End-to-end proof of "Conexões" (the user's MCP servers) with the REAL Claude brain and a REAL stdio MCP server.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/connections-real-prova.mjs [outDir]
//
// The real app (main, preload, bridge, supervised jarbasd, safeStorage) on a temporary --data-dir (Electron's userData is
// <dataDir>/desktop: never the real profile). JARBAS_TEST_BRAIN is NOT set: the installed `claude` answers (it uses the user's
// own login; this script never reads its credentials). The server is fixtures/prova-mcp-server.mjs, added through the Conexões
// dialog with a random test secret PROVA_TOKEN. Clicks are Playwright's, inside the app's own window (no OS input).
// Proves: (a) an "always allow" tool runs with no card; (b) another tool raises the card (through --permission-prompt-tool) and
// a click approves it; (c) a tool named apagar_* is click-only (typed "confirmo N" refused), Recusar blocks the call, a click
// runs it; (d) the secret reaches disk only in the brain's temporary mcp.json (gone after quit) and audit rows hold neither
// it nor tool arguments; (e) the claude argv. Costs a few real Claude turns. Needs a display; not part of `pnpm test`.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-connections-real-shots'));
fs.mkdirSync(shots, { recursive: true });
const SENTINEL = 'NOTA-SENTINELA-7f3a91';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-conn-'));
const dataDir = path.join(tmp, 'data');
const userData = path.join(dataDir, 'desktop');
seedVoiceSetupDone(dataDir);
const runtime = path.join(dataDir, 'run', 'daemon.json');
const provaLog = path.join(tmp, 'prova.log');
const TOKEN = `tok-${crypto.randomBytes(12).toString('hex')}`;
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('JARBAS_')));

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
    await sleep(150);
  }
}
const reached = (fn, what, ms) => waitFor(fn, what, ms).catch(() => false);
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
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
};
const redact = (s) => s.split(TOKEN).join('<TOKEN>');
const provaLines = () => (fs.existsSync(provaLog) ? fs.readFileSync(provaLog, 'utf8').split('\n').filter(Boolean) : []);
const calls = () => provaLines().filter((l) => l.startsWith('apagar_nota')).length;

function filesHolding(dir, needleText) {
  const hits = [];
  const needle = Buffer.from(needleText);
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else {
        try {
          if (fs.statSync(full).size < 200 * 1024 * 1024 && fs.readFileSync(full).includes(needle)) hits.push(path.relative(dir, full).replaceAll('\\', '/'));
        } catch {
          /* locked by a running process: skipped */
        }
      }
    }
  };
  walk(dir);
  return hits;
}
function dbRows(sql) {
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

// ---- page helpers ----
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
const pageText = (page) => page.evaluate(() => document.body.innerText);
async function expandIsland(page) {
  await page.locator('[data-ui="island"]').hover();
  await waitFor(async () => (await page.locator('[data-ui="island"].is-expanded').count()) === 1, 'island expanded');
}
async function openDialog(page, name, title) {
  await expandIsland(page);
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
  await waitFor(async () => (await page.locator('[role="dialog"] h2').allInnerTexts()).includes(title), `${title} dialog`);
}

/** Sends `text`, then watches (cards seen, replies) until the brain's answer settles: `done(replies)` true and nothing new for `quietMs`. */
async function turn(page, text, { done, quietMs = 4000, timeoutMs = 240_000, onCard } = {}) {
  await openPanel(page);
  const before = (await jarbasTexts(page)).length;
  const seenCards = new Set();
  await say(page, text);
  const end = Date.now() + timeoutMs;
  let last = '';
  let lastChange = Date.now();
  for (;;) {
    for (const t of await cardTexts(page)) {
      if (!seenCards.has(t)) {
        seenCards.add(t);
        if (onCard) await onCard(t);
      }
    }
    // the conversation panel closes while a card is handled: bring it back (never while a card is pending) to read the answer
    if ((await panel(page).count()) === 0 && (await cards(page).count()) === 0) await openPanel(page);
    const replies = (await jarbasTexts(page)).slice(before);
    const snap = JSON.stringify(replies);
    if (snap !== last) {
      last = snap;
      lastChange = Date.now();
    }
    if (replies.length > 0 && (done ? done(replies) : true) && Date.now() - lastChange >= quietMs && (await cards(page).count()) === 0) return { replies, cards: [...seenCards] };
    if (Date.now() > end) throw new Error(`timeout: brain answer to "${text.slice(0, 40)}" (replies: ${snap.slice(0, 300)})`);
    await sleep(250);
  }
}
const cardNumber = (t) => /#(\d+)/.exec(t)?.[1];
async function clickCard(page, which) {
  const card = cards(page).first();
  const btn = which === 'yes' ? card.locator('.ji-yes') : card.locator('.ji-no');
  await waitFor(async () => (await btn.isEnabled()), `card ${which} button enabled`, 10_000);
  await sleep(700); // click arming (ARM_MS 400)
  await btn.click();
}

/** The claude process(es) of this run: command lines of every claude.exe whose parent is the daemon. */
function claudeArgv(daemonPid) {
  if (!win32 || !daemonPid) return [];
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${Number(daemonPid)} -and $_.Name -match 'claude' } | ForEach-Object { $_.CommandLine }`;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  return (r.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
}

let app;
let electronPid;
let daemonPid;
let exitCode = 0;
let argvSeen = [];
let mcpJsonWhileAlive;
const mcpJsonPath = path.join(dataDir, 'brain', 'mcp.json');
try {
  app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir, '--mute-audio'], cwd: repoRoot, env: { ...baseEnv, JARBAS_TEST_VOICE: 'fake' } });
  electronPid = app.process().pid;
  const page = await app.firstWindow();
  await page.waitForSelector('.jc-canvas', { timeout: 60_000 });
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: Number(process.env.JARBAS_E2E_CONNECT_MS ?? 90_000) });
  try {
    daemonPid = JSON.parse(fs.readFileSync(runtime, 'utf8')).pid;
  } catch {
    /* best effort */
  }
  log('connected; real brain (no JARBAS_TEST_BRAIN)');

  // ---- add the server through the dialog ----
  await openDialog(page, 'Conexões', 'Conexões');
  const dialog = page.locator('[role="dialog"]');
  await dialog.getByRole('button', { name: 'Adicionar conexão' }).click();
  await dialog.getByLabel('Nome (minúsculas e hífen)').fill('prova');
  await dialog.getByLabel(/^Programa/).fill(process.execPath);
  await dialog.getByLabel(/^Opções/).fill(path.join(here, 'fixtures', 'prova-mcp-server.mjs'));
  await dialog.getByLabel(/^Nomes das variáveis/).fill('PROVA_TOKEN, PROVA_LOG');
  await page.screenshot({ path: path.join(shots, '1-dialog-add.png') });
  await dialog.getByRole('button', { name: 'Adicionar', exact: true }).click();
  const row = dialog.locator('section[aria-label="Conexão prova"]');
  await row.waitFor({ timeout: 20_000 });
  for (const [name, value] of [['PROVA_TOKEN', TOKEN], ['PROVA_LOG', provaLog]]) {
    await row.getByLabel(`Segredo ${name}`).fill(value);
    await row.locator('.jcn-row', { has: page.getByLabel(`Segredo ${name}`) }).getByRole('button', { name: 'Guardar' }).click();
    await waitFor(async () => (await row.innerText()).includes(`${name} (definido)`), `${name} defined`);
  }
  check('the screen never shows the secret value after saving', !(await pageText(page)).includes(TOKEN) && !(await page.content()).includes(TOKEN));
  await row.getByRole('button', { name: 'Testar', exact: true }).click();
  await row.getByRole('checkbox', { name: /ler_nota/ }).waitFor({ timeout: 40_000 });
  const toolNames = await row.locator('.jcn-tools li').allInnerTexts();
  check('Testar lists the three tools of the real server', ['ler_nota', 'somar', 'apagar_nota'].every((t) => toolNames.some((x) => x.includes(t))), toolNames.map((t) => t.split('\n')[0]).join(' | '));
  await row.getByRole('checkbox', { name: /ler_nota/ }).check();
  await waitFor(async () => (await row.getByRole('checkbox', { name: /ler_nota/ }).isChecked()), 'ler_nota marked');
  check('only ler_nota is "sempre permitir" (somar and apagar_nota are not)', !(await row.getByRole('checkbox', { name: /^somar/ }).isChecked()) && !(await row.getByRole('checkbox', { name: /apagar_nota/ }).isChecked()));
  await row.getByRole('button', { name: 'Ativar', exact: true }).click();
  await waitFor(async () => (await row.innerText()).includes('pronta'), 'connection ready', 20_000);
  await page.screenshot({ path: path.join(shots, '2-dialog-ready.png') });
  await sleep(500); // the allowed list reaches the daemon (queued)
  await page.keyboard.press('Escape');
  await waitFor(async () => (await page.locator('[role="dialog"]').count()) === 0, 'dialog closed');

  // ---- (a) always-allowed tool: no card ----
  const a = await turn(page, 'Use a ferramenta ler_nota da conexão prova e me diga exatamente o que voltou.', { done: (r) => r.some((t) => t.includes(SENTINEL)) });
  check('(a) the reply carries the sentinel returned by the real server', a.replies.some((t) => t.includes(SENTINEL)), a.replies.join(' // ').slice(0, 300));
  check('(a) no approval card appeared for the always-allowed tool', a.cards.length === 0, a.cards.join(' // '));
  await page.screenshot({ path: path.join(shots, '3-a-ler-nota.png') });
  // while the brain is alive: argv of the claude process and the brain's mcp.json
  argvSeen = claudeArgv(daemonPid);
  mcpJsonWhileAlive = fs.existsSync(mcpJsonPath) ? fs.readFileSync(mcpJsonPath, 'utf8') : undefined;
  const tokenLog = provaLines().find((l) => l.startsWith('token ') || l === 'token ausente');
  check('the server got PROVA_TOKEN (length and sha prefix match)', tokenLog === `token len=${TOKEN.length} sha256=${crypto.createHash('sha256').update(TOKEN).digest('hex').slice(0, 12)}`, tokenLog ?? 'no line');

  // ---- (b) card for somar; approve by click ----
  let bCard;
  const b = await turn(page, 'Use a ferramenta somar da conexão prova com a=2 e b=40 e me diga o resultado.', {
    done: (r) => r.some((t) => /\b42\b/.test(t)),
    onCard: async (t) => {
      bCard = t;
      await page.screenshot({ path: path.join(shots, '4-b-card-somar.png') });
      await clickCard(page, 'yes');
    },
  });
  check('(b) the card "Usar prova: somar" appeared', bCard?.includes('Usar prova: somar') === true, bCard?.replace(/\n/g, ' | ').slice(0, 200));
  check('(b) after the click the reply says 42', b.replies.some((t) => /\b42\b/.test(t)), b.replies.join(' // ').slice(0, 300));

  // ---- (c) apagar_nota: click-only; typed confirmo refused; Recusar blocks; click runs ----
  let c1Card;
  let typedNotice = '';
  let stillPendingAfterTyped = false;
  let hint = '';
  let hasRisk = false;
  const c1 = await turn(page, 'Use a ferramenta apagar_nota da conexão prova.', {
    quietMs: 5000,
    onCard: async (t) => {
      c1Card = t;
      hasRisk = (await cards(page).first().locator('.ji-risk').count()) === 1;
      hint = await cards(page).first().locator('.ji-hint').innerText();
      await page.screenshot({ path: path.join(shots, '5-c-card-apagar.png') });
      const n = cardNumber(t);
      await say(page, `confirmo ${n}`);
      await sleep(3000);
      stillPendingAfterTyped = (await cards(page).count()) === 1 && calls() === 0;
      typedNotice = (await pageText(page)).split('\n').find((l) => /destrutiv|só o clique|clique/i.test(l) && !l.includes('Pedido destrutivo: só o clique do mouse')) ?? '';
      await page.screenshot({ path: path.join(shots, '6-c-typed-confirmo-refused.png') });
      await clickCard(page, 'no');
    },
  });
  check('(c) the card "Usar prova: apagar_nota" appeared as destructive (risk note + click-only hint)', c1Card?.includes('Usar prova: apagar_nota') === true && hasRisk && /só o clique do mouse/.test(hint), `${hasRisk} | ${hint}`);
  check('(c) typed "confirmo N" did NOT approve it (card still pending, no call logged)', stillPendingAfterTyped, typedNotice);
  check('(c) after Recusar the log shows no apagar_nota call', calls() === 0, c1.replies.join(' // ').slice(0, 300));
  let c2Card;
  const c2 = await turn(page, 'Tente de novo: use a ferramenta apagar_nota da conexão prova.', {
    quietMs: 5000,
    onCard: async (t) => {
      c2Card = t;
      await clickCard(page, 'yes');
    },
  });
  check('(c) second try: the card appeared again and the click approved it', c2Card?.includes('Usar prova: apagar_nota') === true, c2.replies.join(' // ').slice(0, 300));
  await waitFor(async () => calls() === 1, 'apagar_nota logged once after the click', 20_000).catch(() => {});
  check('(c) PROVA_LOG shows exactly one apagar_nota call (only the approved one)', calls() === 1, provaLines().join(' ; '));
  await page.screenshot({ path: path.join(shots, '7-c-after-approve.png') });

  // ---- (d) part 1: while the brain is alive ----
  const alive1 = filesHolding(tmp, TOKEN);
  check('(d) while the brain is alive the secret is on disk only in brain/mcp.json (and the encrypted vault holds none in plain)', alive1.length === 1 && alive1[0] === 'data/brain/mcp.json', alive1.join(', '));
  const vault = path.join(userData, 'mcp-secrets.json');
  check('(d) mcp-secrets.json exists and holds no plaintext secret', fs.existsSync(vault) && !fs.readFileSync(vault, 'utf8').includes(TOKEN));
  const registry = path.join(dataDir, 'mcp-servers.json');
  check('(d) mcp-servers.json (registry) holds names and settings, no value', fs.existsSync(registry) && !fs.readFileSync(registry, 'utf8').includes(TOKEN) && fs.readFileSync(registry, 'utf8').includes('PROVA_TOKEN'));
  const audit = dbRows('SELECT actor, action, detail FROM audit ORDER BY id');
  const auditText = JSON.stringify(audit);
  check('(d) audit rows hold neither the secret nor tool arguments', !auditText.includes(TOKEN) && !/"a":2|"b":40/.test(auditText), `${audit.length} rows; brain_mcp_tool: ${audit.filter((r) => r.action === 'brain_mcp_tool').map((r) => r.detail).join(' ')}`);
  check('(d) audit shows the card outcomes (approved, refused)', audit.some((r) => r.action === 'brain_mcp_tool' && r.detail.includes('"outcome":"approved"')) && audit.some((r) => r.action === 'brain_mcp_tool' && r.detail.includes('"outcome":"refused"')));
  fs.writeFileSync(path.join(shots, 'audit-rows.json'), JSON.stringify(audit, null, 1));
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  try {
    const p = (await app?.firstWindow());
    if (p) await p.screenshot({ path: path.join(shots, 'error.png') });
  } catch {
    /* no window */
  }
} finally {
  // ---- (e) the argv ----
  if (argvSeen.length === 0) argvSeen = claudeArgv(daemonPid);
  const argvText = redact(argvSeen.join('\n'));
  fs.writeFileSync(path.join(shots, 'claude-argv.txt'), argvText);
  log('claude argv (redacted):\n' + argvText);
  check('(e) the claude process was started with --permission-prompt-tool mcp__jarbas__aprovar_ferramenta and --mcp-config', /--permission-prompt-tool\s+mcp__jarbas__aprovar_ferramenta/.test(argvText) && /--mcp-config/.test(argvText), argvText.slice(0, 120));
  if (mcpJsonWhileAlive !== undefined) {
    const j = JSON.parse(mcpJsonWhileAlive);
    fs.writeFileSync(path.join(shots, 'brain-mcp.json.redacted'), redact(mcpJsonWhileAlive));
    check('(d) the brain mcp.json carries ext-prova with the env value (the only place)', JSON.stringify(j).includes(TOKEN) && Object.keys(j.mcpServers ?? {}).includes('ext-prova'), Object.keys(j.mcpServers ?? {}).join(','));
  } else check('(d) the brain mcp.json was read while alive', false, 'not found');

  await app?.close().catch(() => {});
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 20_000);
  check('daemon exited with the app', !!gone);
  await sleep(1000);
  check('(d) after quitting, brain/mcp.json is gone', !fs.existsSync(mcpJsonPath));
  const holders = filesHolding(tmp, TOKEN);
  check('(d) after quitting, the secret value is in no file of the temp data dir / userData', holders.length === 0, holders.join(', '));
  check('(d) the secret is not in the prova log (hash only)', !fs.existsSync(provaLog) || !fs.readFileSync(provaLog, 'utf8').includes(TOKEN));
  forceKill(daemonPid);
  forceKill(electronPid);
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
fs.writeFileSync(path.join(shots, 'results.json'), JSON.stringify(results, null, 1));
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
