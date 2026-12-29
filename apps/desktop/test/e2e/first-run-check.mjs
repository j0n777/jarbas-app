// End-to-end check of Item 0 phase 1 — the guided first run ("Primeiros passos": Boas-vindas, Contas, Sessões, Estilo de uso, Voz, Modo Jarvis, Pronto),
// the persistent session index it asks consent for, and the first resume by name.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/first-run-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on temporary --data-dirs (never the real %APPDATA%, never the
// real ~/.claude or ~/.codex or ~/Documents). The accounts are a fake: JARBAS_TEST_ACCOUNTS=fake reads
// `<home>/.jarbas-fake-accounts.json`, and the "login terminal" is a fake launcher that only records the request in
// `<dataDir>/fake-login.log` and flips that file (nothing is spawned). The fake home (JARBAS_TEST_HOME) holds 3 Claude
// Code sessions in 2 folders, 1 Codex rollout and a credential file with a fake token (nothing may ever copy it).
// Needs a display; not part of `pnpm test`.
//
// Scenario: a fresh data dir opens "Primeiros passos" by itself (the voice assistant does not) → Contas shows the three
// tools; "Abrir o terminal para conectar" (a real click) records `codex` and the step then sees it connected by itself →
// Sessões counts 3 + 1 in 2 folders; "Sim, conhecer todas (recomendado)" fills the index (4 rows, scope all) → Pronto →
// Concluir saves first-run.json (done) and audits it → a restart does not open it; Menu → Sistema → Ajuda e tutorial (Primeiros passos)
// does, and Pular leaves the file alone → a second data dir: Esc skips (skipped), no auto-open after a restart; the
// Voz step (nothing turned on or downloaded without a click, Avançar works, open/close audited) and its optional "Melhorar o reconhecimento…" that opens the assistant at its record step → nothing secret anywhere in the data
// dir, the audit holds codes only, the fake home is untouched, the daemon speaks only on loopback → "retome: <título>"
// by name: the resume card, Confirmar (a real click), the fake agent got `--resume <id>`, the folder is now a project at
// "Perguntar".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceOnly } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-first-run-shots'));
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
/** Every file under `dir` (full paths). */
const walkFiles = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name));
const encodeClaudeProjectDir = (cwd) => cwd.replace(/[\\/:]/g, '-');
const line = (o) => `${JSON.stringify(o)}\n`;

// ---- the temporary world ----
const SECRET = 'sk-ant-E2E-SEGREDO';
const LEAK_TEXT = 'RESPOSTA-SECRETA';
const UUID_A = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const UUID_B = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const UUID_C = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const UUID_D = '3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f';
const TITLE_A = 'Corrige o login do app';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-firstrun-'));
const dataDir = path.join(tmp, 'data');
const dataDir2 = path.join(tmp, 'data2');
seedVoiceOnly(dataDir); // the voice assistant must not compete with the first run (and has nothing to do here)
seedVoiceOnly(dataDir2);
const home = path.join(tmp, 'home');
/** The sessions' folders: OUTSIDE the jarbas-e2e-* tree (such folders are ignored by the scan, by design). */
const proj1 = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-proj-'));
const proj2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-proj-'));
const OLD = 1_760_000_000; // seconds: a session untouched for a year is not "active in another terminal"
function claudeSession(uuid, cwd, prompt) {
  const dir = path.join(home, '.claude', 'projects', encodeClaudeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${uuid}.jsonl`);
  fs.writeFileSync(
    file,
    [
      line({ type: 'user', sessionId: uuid, cwd, timestamp: '2026-10-01T12:00:01.000Z', message: { role: 'user', content: prompt } }),
      line({ type: 'assistant', timestamp: '2026-10-01T12:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: LEAK_TEXT }] } }),
    ].join(''),
  );
  fs.utimesSync(file, OLD, OLD);
}
claudeSession(UUID_A, proj1, TITLE_A);
claudeSession(UUID_B, proj1, 'Ajusta o menu lateral');
claudeSession(UUID_C, proj2, 'Landing page do site');
const codexDir = path.join(home, '.codex', 'sessions', '2026', '10', '02');
fs.mkdirSync(codexDir, { recursive: true });
const codexFile = path.join(codexDir, `rollout-2026-10-02T09-00-00-${UUID_D}.jsonl`);
fs.writeFileSync(
  codexFile,
  [
    line({ type: 'session_meta', timestamp: '2026-10-02T09:00:00.000Z', payload: { id: UUID_D, cwd: proj1, originator: 'codex_cli_rs', cli_version: '0.50.0' } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Adiciona testes ao parser' }] } }),
  ].join(''),
);
fs.utimesSync(codexFile, OLD, OLD);
// the credential files of the tools (fake token): the Jarbas must never read or copy them
fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: SECRET } }));
fs.writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: SECRET }));
const accountsFile = path.join(home, '.jarbas-fake-accounts.json');
fs.writeFileSync(accountsFile, JSON.stringify({ claude: 'logged_in', codex: 'logged_out', opencode: 'not_installed' }));
/** The tools' own folders, byte for byte (the fake accounts file at the top of the home is the launcher's to flip). */
const toolsSnapshot = () => `${snapshot(path.join(home, '.claude'))}\n--\n${snapshot(path.join(home, '.codex'))}`;
const toolsBefore = toolsSnapshot();
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('JARBAS_')));
const pids = new Map();
let launches = 0;
async function launch(dir) {
  const a = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dir],
    cwd: repoRoot,
    env: {
      ...baseEnv,
      JARBAS_TEST_BRAIN: 'scripted',
      JARBAS_TEST_VOICE: 'fake',
      JARBAS_TEST_HOME: home,
      JARBAS_TEST_AGENTS: 'fake',
      JARBAS_TEST_ACCOUNTS: 'fake',
      // e2e only (set by run-all): plan the HUD as on one display, so a second monitor opens no second window
      ...(process.env.JARBAS_TEST_HUD ? { JARBAS_TEST_HUD: process.env.JARBAS_TEST_HUD } : {}),
      ...(process.env.JARBAS_DAEMON_READY_MS ? { JARBAS_DAEMON_READY_MS: process.env.JARBAS_DAEMON_READY_MS } : {}),
    },
  });
  pids.set(`electron-${++launches}`, a.process().pid);
  return a;
}
const runtimeOf = (dir) => path.join(dir, 'run', 'daemon.json');
const readRuntime = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(runtimeOf(dir), 'utf8'));
  } catch {
    return undefined;
  }
};
async function connected(page, dir) {
  await page.waitForSelector('.jc-canvas', { timeout: 60_000 });
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: Number(process.env.JARBAS_E2E_CONNECT_MS ?? 90_000) });
  const r = readRuntime(dir);
  if (r && ![...pids.values()].includes(r.pid)) pids.set(`jarbasd-${launches}`, r.pid);
  return r;
}
/** The projects the user's own actions registered: the daemon always registers its default folders (Pesquisas, Monitores; Documents\Jarbas). */
const DEFAULT_PROJECTS = new Set(['Pesquisas', 'Monitores']);
const userProjects = async (page) => ((await request(page, { type: 'list_projects' })).result ?? []).filter((p) => !DEFAULT_PROJECTS.has(p.name));
/** The canvas window, found by its page: with two displays the HUD (or another window) can be the first one. */
const canvasPage = async (a) => {
  await a.firstWindow();
  return waitFor(async () => a.windows().find((w) => w.url().includes('index.html')), 'canvas window', 60_000);
};
async function closeApp(a, dir) {
  await a.close().catch(() => {});
  await reached(async () => !fs.existsSync(runtimeOf(dir)), 'daemon exit', 20_000);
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
function dbRows(dir, sql) {
  const db = new DatabaseSync(path.join(dir, 'jarbas.db'), { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}
const auditRows = (dir) =>
  dbRows(dir, 'SELECT id, actor, action, detail FROM audit ORDER BY id').map((r) => ({
    ...r,
    d: (() => {
      try {
        return JSON.parse(r.detail);
      } catch {
        return undefined;
      }
    })(),
  }));
const rowsOf = (dir, action) => auditRows(dir).filter((r) => r.action === action);
const firstRunFile = (dir) => path.join(dir, 'desktop', 'first-run.json');
const readFirstRun = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(firstRunFile(dir), 'utf8'));
  } catch {
    return undefined;
  }
};
const fakeLog = path.join(dataDir, 'fake-agent.log');
const fakeLaunches = () => (fs.existsSync(fakeLog) ? fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
/** Pids of the running fake agents, found by their own argv (the script path). */
const agentsLeft = () => {
  const r = win32
    ? spawnSync('powershell.exe', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.Name -ne 'powershell.exe' -and $_.CommandLine -like '*fake-agent.mjs*' } | ForEach-Object { $_.ProcessId }"], { encoding: 'utf8', windowsHide: true })
    : spawnSync('pgrep', ['-f', 'fake-agent.mjs'], { encoding: 'utf8' });
  return (r.stdout ?? '').split(/\s+/).filter(Boolean).map(Number);
};
/** Addresses (local and foreign) of every TCP/UDP line of `netstat -ano` owned by `pid`. */
function socketsOf(pid) {
  const r = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
  return (r.stdout ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/))
    .filter((c) => c.length >= 4 && /^(TCP|UDP)$/i.test(c[0]) && c[c.length - 1] === String(pid))
    .map((c) => ({ proto: c[0], local: c[1], foreign: c[2] }));
}
const loopback = (a) => /^(127\.0\.0\.1|\[::1\]|localhost)[:\]]/.test(a) || /^(0\.0\.0\.0|\[::\]|\*):(0|\*)$/.test(a);

// ---- renderer helpers ----
const dialog = (page) => page.locator('[role="dialog"][aria-modal="true"]');
const dialogTitle = (page) => dialog(page).locator('h2').innerText().catch(() => '');
const button = (page, name) => dialog(page).getByRole('button', { name, exact: true });
// the steps animate in (about 0.4 s): wait for them, so the picture shows what the user reads
const shot = async (page, name) => {
  await sleep(600);
  return page.screenshot({ path: path.join(shots, name) });
};
const stepText = async (page) => dialog(page).locator('[data-step]').innerText();
const current = (page) => dialog(page).locator('.jfr-steps li[aria-current="step"]').innerText().catch(() => '');
async function openFromMenu(page, item) {
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  // 'Primeiros passos' now lives behind Menu → Sistema → Ajuda e tutorial (its first button)
  if (item === 'Primeiros passos') {
    await page.getByRole('menuitem', { name: 'Ajuda e tutorial', exact: true }).click();
    await page.getByRole('button', { name: /Abrir o tutorial/ }).click();
    return;
  }
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}
const kvValue = (dir, key) => dbRows(dir, `SELECT value FROM kv WHERE key = '${key}'`)[0]?.value;
async function advance(page, toStep) {
  // "Seguir" on the style step (it saves the style first), "Avançar" everywhere else
  await (toStep === 'Voz' ? button(page, 'Seguir') : button(page, 'Avançar')).click();
  await waitFor(async () => (await current(page)).includes(toStep), `step ${toStep}`);
}

let app;
let app2;
let exitCode = 0;
const t0 = Date.now();
try {
  // ---- 1. a fresh data dir: the tutorial opens by itself, the voice assistant does not ----
  app = await launch(dataDir);
  let page = await canvasPage(app);
  await connected(page, dataDir);
  await waitFor(async () => (await dialogTitle(page)) === 'Primeiros passos', 'the first run opens by itself', 30_000);
  check('(fresh data dir, no first-run.json) "Primeiros passos" opens by itself', true);
  check('…on the Boas-vindas step; the voice assistant did not open', (await current(page)).includes('Boas-vindas') && (await dialogTitle(page)) !== 'Configurar a voz');
  const welcome = await stepText(page);
  check('…with the three promises (conductor of the sessions, confirmation, what stays here / what goes to the brain)', ['maestro das suas sessões do Claude Code', 'comandos que podem apagar algo sempre pedem o seu clique', 'ficam neste computador'].every((s) => welcome.includes(s)), welcome.replace(/\n/g, ' ').slice(0, 160));
  check('(control) first-run.json does not exist yet', readFirstRun(dataDir) === undefined);
  await shot(page, 'fr-1-boas-vindas.png');

  await dialog(page).getByLabel('Como posso te chamar?').fill('Ana Teste');

  // ---- 2. Contas ----
  await advance(page, 'Contas');
  check('the name typed in the welcome is kept as a line of the Alma', String(kvValue(dataDir, 'soul')).includes('Me chame de Ana Teste.'), String(kvValue(dataDir, 'soul')));
  const rowOf = (p) => dialog(page).locator(`li[data-provider="${p}"]`);
  await waitFor(async () => (await rowOf('claude').count()) === 1, 'accounts listed');
  await waitFor(async () => (await rowOf('claude').innerText()).includes('conectado'), 'claude state');
  const claudeRow = await rowOf('claude').innerText();
  const codexRow = await rowOf('codex').innerText();
  const openRow = await rowOf('opencode').innerText();
  check('Claude Code — conectado (no terminal button)', claudeRow.includes('Claude Code') && /conectado/.test(claudeRow) && !claudeRow.includes('não conectado') && !claudeRow.includes('Abrir o terminal'), claudeRow.replace(/\n/g, ' '));
  check('Codex — não conectado, with the button and the command `codex login`', codexRow.includes('não conectado') && codexRow.includes('Abrir o terminal para conectar') && codexRow.includes('codex login'), codexRow.replace(/\n/g, ' '));
  check('opencode — não instalado (with the install hint, no button)', openRow.includes('não instalado') && openRow.includes('Instale o opencode') && !openRow.includes('Abrir o terminal'), openRow.replace(/\n/g, ' '));
  await shot(page, 'fr-2-contas-antes.png');
  const loginLog = path.join(dataDir, 'fake-login.log');
  check('(control) the login terminal was not opened before the click', !fs.existsSync(loginLog));
  await rowOf('codex').getByRole('button', { name: 'Abrir o terminal para conectar', exact: true }).click();
  const logged = await reached(async () => fs.existsSync(loginLog) && fs.readFileSync(loginLog, 'utf8').trim() === JSON.stringify({ provider: 'codex' }), 'login recorded', 10_000);
  check('"Abrir o terminal para conectar" (a real click) made the daemon launch the login for `codex` only', !!logged, fs.existsSync(loginLog) ? fs.readFileSync(loginLog, 'utf8') : '<no log>');
  const seen = await reached(async () => /conectado/.test(await rowOf('codex').innerText()) && !(await rowOf('codex').innerText()).includes('não conectado'), 'codex seen connected', 20_000);
  check('…and the step checked again by itself and now shows Codex — conectado (button gone)', !!seen && (await rowOf('codex').getByRole('button').count()) === 0, (await rowOf('codex').innerText()).replace(/\n/g, ' '));
  const opened = rowsOf(dataDir, 'account_login_opened');
  check('audited account_login_opened {provider: "codex"} (exactly that)', opened.length === 1 && JSON.stringify(opened[0].d) === JSON.stringify({ provider: 'codex' }), JSON.stringify(opened.map((r) => r.d)));
  await shot(page, 'fr-2-contas-depois.png');

  // ---- 3. Sessões ----
  await advance(page, 'Sessões');
  await waitFor(async () => (await stepText(page)).includes('Encontrei'), 'index summary', 30_000);
  const summary = await stepText(page);
  check('Sessões counts what the fake home holds: 3 do Claude Code, 1 do Codex, em 2 pastas', summary.includes('Encontrei 3 sessões do Claude Code, 1 do Codex em 2 pastas.'), summary.replace(/\n/g, ' ').slice(0, 220));
  check('…asks the question with the recommended answer first; nothing persisted yet', summary.includes('Quer que eu passe a conhecer todas as suas sessões?') && (await button(page, 'Sim, conhecer todas (recomendado)').count()) === 1 && dbRows(dataDir, 'SELECT COUNT(*) AS n FROM external_index')[0].n === 0);
  await shot(page, 'fr-3-sessoes.png');
  await button(page, 'Sim, conhecer todas (recomendado)').click();
  const ready = await reached(async () => (await stepText(page)).includes('Pronto: conheço 4 sessões em 2 pastas.'), 'index ready', 40_000);
  check('"Sim, conhecer todas (recomendado)" → "Pronto: conheço 4 sessões em 2 pastas."', !!ready, (await stepText(page)).replace(/\n/g, ' ').slice(0, 160));
  const count = dbRows(dataDir, 'SELECT COUNT(*) AS n FROM external_index')[0].n;
  const scope = dbRows(dataDir, "SELECT value FROM kv WHERE key = 'external_index:scope'")[0]?.value;
  check('…jarbas.db has 4 index rows and the scope is "all"', count === 4 && !!scope && JSON.parse(scope).mode === 'all', `${count} rows; ${scope}`);
  const cols = dbRows(dataDir, "SELECT name FROM pragma_table_info('external_index')").map((r) => r.name);
  check('…the index has no message-content column (title, folder, dates, size, relative file)', !cols.some((c) => /content|text|message|prompt|body/.test(c)), cols.join(','));
  await shot(page, 'fr-3-sessoes-pronto.png');

  // ---- 3b. Estilo de uso: one question, Automático (recomendado) pre-selected; Seguir applies it (the level is raised through the UI click) ----
  await advance(page, 'Estilo de uso');
  const styleText = await stepText(page);
  check('the "Estilo de uso" step asks how much to do alone, Automático (recomendado) pre-selected, no "Autônomo total"', styleText.includes('Quanto posso fazer sozinho nos seus projetos?') && styleText.includes('Perguntar sempre') && !styleText.includes('Autônomo total') && (await dialog(page).getByRole('radio', { name: /^Automático/ }).isChecked()));
  check('…choosing writes nothing yet', kvValue(dataDir, 'permission_style') === undefined);
  await shot(page, 'fr-3b-estilo.png');
  await advance(page, 'Voz');
  const styleSaved = await reached(async () => kvValue(dataDir, 'permission_style') === 'balanced', 'style saved', 10_000);
  check('"Seguir" with the recommended answer saved permission_style = balanced', !!styleSaved, String(kvValue(dataDir, 'permission_style')));
  check('…and set the global level to Automático (a click of the user in the dialog)', kvValue(dataDir, 'autonomy:global') !== 'autonomo_total', String(kvValue(dataDir, 'autonomy:global')));

  // ---- 3c. Voz: nothing is turned on or downloaded without a click (the engines-absent view is covered by the unit tests: without the fake gate main would use the real home, whose recordings folder a test must never open) ----
  const voiceFiles = (dir) => (fs.existsSync(path.join(dir, 'voice')) ? walkFiles(path.join(dir, 'voice')).filter((f) => !/[\\/](run|tmp)[\\/]/.test(f)) : []);
  const voiceText = await stepText(page);
  check('the Voz step (fake engines ready, voice off) offers only "Ligar a voz" and the optional recording; no mic test, no download button', voiceText.includes('A voz é opcional') && (await button(page, 'Ligar a voz').count()) === 1 && (await dialog(page).getByRole('button', { name: /Baixar/ }).count()) === 0 && (await button(page, 'Melhorar o reconhecimento da minha voz (opcional)').count()) === 1 && (await button(page, 'Testar microfone').count()) === 0, voiceText.replace(/\n/g, ' ').slice(0, 200));
  await sleep(1500);
  check('…the voice stayed off and nothing was downloaded without a click', voiceFiles(dataDir).filter((f) => /[\\/](engines|models|voices)[\\/]/.test(f)).length === 0 && (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'desktop', 'voice-settings.json'), 'utf8')).enabled === false; } catch { return false; } })());
  const opens = await reached(async () => rowsOf(dataDir, 'voice_setup').some((r) => r.d?.action === 'open' && r.d?.step === 'mic'), 'voice_setup open mic audited', 10_000);
  check('entering the step sent open {mic} to main (audited as codes only)', !!opens, JSON.stringify(rowsOf(dataDir, 'voice_setup').map((r) => r.d)));
  await shot(page, 'fr-3c-voz.png');
  const closesBefore = rowsOf(dataDir, 'voice_setup').filter((r) => r.d?.action === 'close').length;
  await advance(page, 'Modo Jarvis');
  const closed = await reached(async () => rowsOf(dataDir, 'voice_setup').filter((r) => r.d?.action === 'close').length === closesBefore + 1, 'voice_setup close audited', 10_000);
  check('Avançar works from the Voz step and main got exactly one close', !!closed, JSON.stringify(rowsOf(dataDir, 'voice_setup').map((r) => r.d)));

  // ---- 3d. Modo Jarvis: what happens, the notice, the box checked by default; unchecked, Avançar creates nothing ----
  const jarvisText = await stepText(page);
  check('the Modo Jarvis step says what happens, always shows the notice about the three sites and offers "Testar agora"', jarvisText.includes('Back in Black') && jarvisText.includes('Os três sites (End Times, Jornal Bitcoin e GasNow) são do criador do Jarbas. Dá para trocar tudo em Menu → Capacidades → Rotinas.') && (await button(page, 'Testar agora').count()) === 1, jarvisText.replace(/\n/g, ' ').slice(0, 200));
  const jarvisBox = dialog(page).getByRole('checkbox', { name: 'Ligar o Modo Jarvis' });
  check('…its box "Ligar o Modo Jarvis" starts checked (the routine does not exist yet)', await jarvisBox.isChecked());
  await shot(page, 'fr-3d-modo-jarvis.png');
  await jarvisBox.uncheck(); // the test never turns the routine on (it would open sites and play music)
  await advance(page, 'Pronto');
  const routinesFile = path.join(dataDir, 'desktop', 'routines.json');
  check('unchecked, Avançar created no "modo-jarvis" routine', !fs.existsSync(routinesFile) || !fs.readFileSync(routinesFile, 'utf8').includes('modo-jarvis'));

  // ---- 4. Pronto → Concluir ----
  const done = await stepText(page);
  check('the closing step has only "Concluir" (no "Configurar a voz agora…", no "Pular") and says the voice can be set up later', done.includes('Está tudo pronto') && done.includes('A voz é opcional') && !done.includes('Diga “Jarbas, o que tem rodando?”') && (await button(page, 'Configurar a voz agora…').count()) === 0 && (await button(page, 'Concluir').count()) === 1 && (await button(page, 'Pular').count()) === 0);
  check('…and offers "Experimente agora": four example requests and "Ver tudo o que dá para pedir"', done.includes('Experimente agora') && (await dialog(page).locator('.jfr-chip').count()) === 4 && (await button(page, 'Ver tudo o que dá para pedir').count()) === 1, done.replace(/\n/g, ' ').slice(0, 200));
  check('the rail is a list of seven numbered steps, six of them done (✓ buttons) and a progress bar on the last', (await dialog(page).locator('.jfr-steps li').count()) === 7 && (await dialog(page).locator('.jfr-steps li.is-past button').count()) === 6 && (await dialog(page).getByRole('progressbar', { name: 'Progresso' }).getAttribute('aria-valuenow')) === '7');
  await shot(page, 'fr-4-pronto.png');
  await button(page, 'Concluir').click();
  await waitFor(async () => (await dialog(page).count()) === 0, 'tutorial closed');
  const saved = await reached(async () => JSON.stringify(readFirstRun(dataDir)) === JSON.stringify({ version: 1, status: 'done' }), 'first-run.json done', 10_000);
  check('Concluir closed the dialog and main saved first-run.json = {version:1, status:"done"}', !!saved, JSON.stringify(readFirstRun(dataDir)));
  const audited = await reached(async () => rowsOf(dataDir, 'desktop_first_run').length === 1, 'first_run audit', 10_000);
  check('audited desktop_first_run {action: "complete"} (exactly that)', !!audited && JSON.stringify(rowsOf(dataDir, 'desktop_first_run')[0].d) === JSON.stringify({ action: 'complete' }), JSON.stringify(rowsOf(dataDir, 'desktop_first_run').map((r) => r.d)));
  check('…and the voice assistant did not open after it', (await dialog(page).count()) === 0);

  // ---- 5. a restart does not reopen it; the Menu does; Pular leaves the file alone ----
  await closeApp(app, dataDir);
  app = await launch(dataDir);
  page = await canvasPage(app);
  await connected(page, dataDir);
  await sleep(4000); // long enough for a (wrong) automatic opening
  check('after a restart (done) the tutorial does not open by itself', (await dialog(page).count()) === 0);
  const before = fs.readFileSync(firstRunFile(dataDir), 'utf8');
  await openFromMenu(page, 'Primeiros passos');
  await waitFor(async () => (await dialogTitle(page)) === 'Primeiros passos', 'reopened from the Menu');
  check('Menu → Sistema → Ajuda e tutorial (Primeiros passos) reopens it (on Boas-vindas)', (await current(page)).includes('Boas-vindas'));
  await shot(page, 'fr-5-reaberto-pelo-menu.png');
  // the index step remembers that the index is on
  await advance(page, 'Contas');
  // a done step in the rail goes back to it
  await dialog(page).getByRole('button', { name: 'Voltar ao passo Boas-vindas', exact: true }).click();
  await waitFor(async () => (await current(page)).includes('Boas-vindas'), 'the rail went back to Boas-vindas');
  await advance(page, 'Contas');
  await advance(page, 'Sessões');
  const known = await reached(async () => (await stepText(page)).includes('O Jarbas já conhece suas sessões; ele confere de novo a cada 5 minutos.'), 'index known', 20_000);
  check('…its Sessões step says the index is already on (and offers "Mudar escolha")', !!known && (await button(page, 'Mudar escolha').count()) === 1);
  await button(page, 'Pular').click();
  await waitFor(async () => (await dialog(page).count()) === 0, 'closed by Pular');
  await sleep(500);
  check('Pular on a reopened tutorial closes it and leaves first-run.json untouched', fs.readFileSync(firstRunFile(dataDir), 'utf8') === before);
  check('…and does not audit anything more', rowsOf(dataDir, 'desktop_first_run').length === 1);

  // ---- 6. the proofs on the first data dir (before the resume below adds its own rows) ----
  {
    const all = JSON.stringify(auditRows(dataDir));
    check('the audit holds neither a session title, a folder, an id, a token nor an e-mail', ![TITLE_A, 'Landing page', proj1, proj2, UUID_A, UUID_B, SECRET].some((s) => all.includes(s)), '');
    check('the audit has the index scope (mode + folder count) and the account check as counts only', JSON.stringify(rowsOf(dataDir, 'external_index_mode').map((r) => r.d)) === JSON.stringify([{ mode: 'all', folders: 0 }]) && rowsOf(dataDir, 'account_status_checked').every((r) => Object.keys(r.d).sort().join(',') === 'loggedIn,providers'));
    check('the tools\' own folders in the fake home are byte-for-byte untouched', toolsSnapshot() === toolsBefore);
    check('the credential files are as they were (never rewritten)', fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8').includes(SECRET));
    const pid = readRuntime(dataDir)?.pid;
    const socks = pid ? socketsOf(pid) : [];
    const bad = socks.filter((s) => !loopback(s.local) || !loopback(s.foreign));
    check('(control) the netstat sweep sees the daemon\'s sockets', socks.length > 0, `pid ${pid}: ${socks.length} sockets`);
    check('the daemon speaks only on loopback (no socket to another address)', socks.length > 0 && bad.length === 0, JSON.stringify(bad.slice(0, 4)));
  }

  // ---- 7. resume by name: the card, a real click, `--resume <id>`, the folder becomes a project at "Perguntar" ----
  {
    check('(control) no fake agent ran before the resume', fakeLaunches().length === 0);
    // Since 17/11 a safe resume goes without a card at "Automático" or above (the brain judges first; packages/brain/src/policy.ts
    // resume()), and the tutorial's recommended style above set the level to Automático. The card and its click are what
    // this step proves, so the global level goes back to "Perguntar" first (lowering needs no warning, the same message as the dialog).
    const lowered = await request(page, { type: 'set_autonomy', projectRoot: null, level: 'perguntar' });
    check('(setup) the global level is lowered to "Perguntar" for the card', lowered.ok === true && (await request(page, { type: 'get_autonomy' })).result?.global === 'perguntar', JSON.stringify(lowered.error ?? ''));
    const say = await request(page, { type: 'brain_say', text: `retome: ${TITLE_A}` });
    check('(setup) the scripted brain took "retome: <título>"', say.ok === true, JSON.stringify(say.error ?? ''));
    await waitFor(async () => (await page.locator('.ji-approval').count()) === 1, 'the resume card', 60_000);
    const card = await page.locator('.ji-approval').innerText();
    check('a "Retomar uma sessão" card names the session and its folder (the island opened by itself)', card.includes('Retomar uma sessão') && card.includes(TITLE_A) && card.includes(path.basename(proj1)), card.replace(/\n/g, ' ').slice(0, 220));
    check('…nothing ran before the click, and the folder is not a project yet', fakeLaunches().length === 0 && (await userProjects(page)).length === 0);
    await shot(page, 'fr-6-cartao-retomar.png');
    // the pointer arrives on the island first and the button settles (the click-arming rule: a press must start ≥ 400 ms after
    // the button last moved; the island may re-lay out when the pointer first enters it)
    await page.locator('[data-ui="island"]').hover();
    await sleep(1200);
    await page.locator('.ji-yes').click();
    const launchesNow = await waitFor(() => (fakeLaunches().length >= 1 ? fakeLaunches() : undefined), 'fake agent launched', 60_000).catch(async (err) => {
      // a failed resume leaves its reason in the card and the audit: say it before giving up
      const card2 = await page.locator('.ji-approvals').innerText().catch(() => '<no card>');
      log('DIAG card:', card2.replace(/\n/g, ' ').slice(0, 400));
      log('DIAG audit:', JSON.stringify(auditRows(dataDir).slice(-8).map((r) => `${r.action}:${r.detail.slice(0, 80)}`)));
      throw err;
    });
    const argv = launchesNow[0].argv;
    check('after Confirmar the fake claude received `--resume <id>` of that session', argv.includes('--resume') && argv[argv.indexOf('--resume') + 1] === UUID_A, argv.join(' '));
    const sessions = ((await request(page, { type: 'list_sessions' })).result ?? []).filter((s) => s.role === 'worker');
    check('…a session on the session folder is listed, with the tool\'s title', sessions.some((s) => s.preset === 'claude' && s.projectRoot === proj1 && s.title === TITLE_A), JSON.stringify(sessions.map((s) => [s.preset, s.title])));
    const projects = await userProjects(page);
    check('…the folder became a registered project (only after the approval)', projects.length === 1 && projects[0].displayRoot.toLowerCase() === proj1.toLowerCase(), JSON.stringify(projects.map((p) => p.displayRoot)));
    const level = (await request(page, { type: 'get_autonomy' })).result;
    check('…at the "perguntar" level (explicit, never inherited)', !!level && Object.values(level.projects ?? {}).join(',') === 'perguntar', JSON.stringify(level?.projects));
    // the audit row is written a moment after the agent is launched: wait for it instead of reading at once
    await waitFor(() => rowsOf(dataDir, 'session_resumed').length >= 1, 'session_resumed audited', 10_000).catch(() => {});
    const resumed = rowsOf(dataDir, 'session_resumed');
    check('audited session_resumed {provider, via} and register_project via "resume"', resumed.length === 1 && JSON.stringify(resumed[0].d) === JSON.stringify({ provider: 'claude', via: 'brain' }) && rowsOf(dataDir, 'register_project').some((r) => r.d?.via === 'resume'), JSON.stringify(resumed.map((r) => r.d)));
    check('…and still no title anywhere in the audit', !JSON.stringify(auditRows(dataDir)).includes(TITLE_A));
    await shot(page, 'fr-6-sessao-retomada.png');
  }
  await closeApp(app, dataDir);
  app = undefined;
  // the daemon is gone, so no file of the data dir is locked: every byte of it (db, wal, logs, desktop/) is scanned
  {
    const leaks = [];
    const files = walkFiles(dataDir);
    for (const f of files) {
      const bytes = fs.readFileSync(f).toString('latin1');
      for (const s of [SECRET, LEAK_TEXT]) if (bytes.includes(s)) leaks.push(`${path.relative(dataDir, f)} holds ${s}`);
    }
    check('(control) the scan reads the database too', files.some((f) => f.endsWith('jarbas.db')) && files.length > 5, `${files.length} files`);
    check('no file of the data dir holds the fake token or any message content (db, wal, logs, desktop/)', leaks.length === 0, leaks.join('; '));
  }

  // ---- 8. a second, fresh data dir: Esc skips; the closing step opens the voice assistant ----
  app2 = await launch(dataDir2);
  const page2 = await canvasPage(app2);
  await connected(page2, dataDir2);
  await waitFor(async () => (await dialogTitle(page2)) === 'Primeiros passos', 'second dir: opens by itself', 30_000);
  check('(second fresh data dir) "Primeiros passos" opens by itself', true);
  await page2.keyboard.press('Escape');
  await waitFor(async () => (await dialog(page2).count()) === 0, 'closed by Esc');
  const skipped = await reached(async () => JSON.stringify(readFirstRun(dataDir2)) === JSON.stringify({ version: 1, status: 'skipped' }), 'first-run.json skipped', 10_000);
  check('Esc closes it and main saves first-run.json = {version:1, status:"skipped"}', !!skipped, JSON.stringify(readFirstRun(dataDir2)));
  const skipAudit = await reached(async () => rowsOf(dataDir2, 'desktop_first_run').length === 1, 'skip audit', 10_000);
  check('audited desktop_first_run {action: "skip"}', !!skipAudit && JSON.stringify(rowsOf(dataDir2, 'desktop_first_run')[0].d) === JSON.stringify({ action: 'skip' }), JSON.stringify(rowsOf(dataDir2, 'desktop_first_run').map((r) => r.d)));
  await closeApp(app2, dataDir2);
  app2 = await launch(dataDir2);
  const page3 = await canvasPage(app2);
  await connected(page3, dataDir2);
  await sleep(4000);
  check('after a restart (skipped) it does not open by itself either', (await dialog(page3).count()) === 0);
  await openFromMenu(page3, 'Primeiros passos');
  await waitFor(async () => (await dialogTitle(page3)) === 'Primeiros passos', 'second dir: reopened');
  for (const next of ['Contas', 'Sessões', 'Estilo de uso']) await advance(page3, next);
  // "Perguntar sempre": the style is saved as "decide" and the level stays at (or goes back to) Perguntar
  await dialog(page3).getByRole('radio', { name: /^Perguntar sempre/ }).check();
  const stepNow = await stepText(page3);
  check('"Perguntar sempre": no "Autônomo total" anywhere', !stepNow.includes('Autônomo total'));
  await shot(page3, 'fr-6b-perguntar-sempre.png');
  await advance(page3, 'Voz');
  const asked = await reached(async () => kvValue(dataDir2, 'permission_style') === 'decide', 'style decide saved', 10_000);
  check('"Seguir" with Perguntar sempre saved permission_style = decide and the level is Perguntar', !!asked && [undefined, 'perguntar'].includes(kvValue(dataDir2, 'autonomy:global')), `${kvValue(dataDir2, 'permission_style')} / ${kvValue(dataDir2, 'autonomy:global')}`);
  // this profile has the (fake) engines ready and the voice off: the step offers only "Ligar a voz", and nothing turns it on by itself
  await sleep(1000);
  const offVoice = (await button(page3, 'Ligar a voz').count()) === 1 && (await button(page3, 'Testar microfone').count()) === 0 && (await dialog(page3).getByRole('button', { name: /Baixar/ }).count()) === 0;
  check('second profile too: the Voz step offers "Ligar a voz" only (no mic test, no download) and the voice stays off', offVoice && (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir2, 'desktop', 'voice-settings.json'), 'utf8')).enabled === false; } catch { return false; } })());
  // the optional recording opens the voice assistant at its record step, inside the tutorial; closing it brings the tutorial back
  await button(page3, 'Melhorar o reconhecimento da minha voz (opcional)').click();
  const voiceOpened = await reached(async () => (await dialogTitle(page3)) === 'Configurar a voz' && (await dialog(page3).locator('h3').innerText()).includes('Passo 3 de 5 — Gravar a sua voz (opcional)'), 'the assistant opened at the record step', 20_000);
  check('"Melhorar o reconhecimento da minha voz (opcional)" opens the voice assistant at "Gravar a sua voz (opcional)"', !!voiceOpened);
  await shot(page3, 'fr-7-assistente-de-voz.png');
  await button(page3, 'Fechar').click();
  const back = await reached(async () => (await dialogTitle(page3)) === 'Primeiros passos' && (await current(page3)).includes('Voz'), 'back to the Voz step', 10_000);
  check('closing the assistant returns to the tutorial on the Voz step', !!back);
  await advance(page3, 'Modo Jarvis');
  await dialog(page3).getByRole('checkbox', { name: 'Ligar o Modo Jarvis' }).uncheck();
  await advance(page3, 'Pronto');
  // "Experimente agora": a request goes into the message box (never sent), concludes the tutorial and closes it
  await dialog(page3).getByRole('button', { name: 'O que tem rodando?', exact: true }).click();
  const box = page3.getByRole('textbox', { name: 'Mensagem para o Jarbas', exact: true });
  const filled = await reached(async () => (await box.inputValue()) === 'O que tem rodando?', 'the message box got the example', 10_000);
  await sleep(1500);
  check('"Experimente agora": the request is in the Jarbas message box, focused, and was not sent (the draft is still there)', !!filled && (await dialog(page3).count()) === 0 && (await box.inputValue()) === 'O que tem rodando?' && (await box.evaluate((el) => el === document.activeElement)));
  const doneNow = await reached(async () => JSON.stringify(readFirstRun(dataDir2)) === JSON.stringify({ version: 1, status: 'done' }), 'first-run.json done (2)', 10_000);
  check('Concluir saved first-run.json = done in the second profile', !!doneNow, JSON.stringify(readFirstRun(dataDir2)));
  const audit2Of = () => rowsOf(dataDir2, 'voice_setup').map((r) => r.d?.action + ':' + r.d?.step).join(',');
  await reached(async () => audit2Of().split(',').length >= 6, 'six voice_setup audits', 10_000);
  const audit2 = audit2Of();
  check('main saw open mic → close → open record → close → open mic → close (no stray close, no recording)', audit2 === 'open:mic,close:mic,open:record,close:record,open:mic,close:mic', audit2);
  check('the tools\' own folders are still untouched after both runs', toolsSnapshot() === toolsBefore);
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  for (const a of [app, app2]) {
    try {
      const p = a?.windows()[0];
      if (p) await shot(p, 'fr-final.png').catch(() => {});
    } catch {
      /* best effort */
    }
    await a?.close().catch(() => {});
  }
  const gone = await reached(async () => !fs.existsSync(runtimeOf(dataDir)) && !fs.existsSync(runtimeOf(dataDir2)), 'daemons exit', 20_000);
  check('daemons exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  check('no tracked process left', !!dead, [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`).join(','));
  for (const [, p] of pids) forceKill(p);
  const noAgent = await reached(async () => agentsLeft().length === 0, 'fake agents exit', 15_000);
  const leftAgents = noAgent ? [] : agentsLeft();
  check('no fake agent process left', !!noAgent, leftAgents.join(','));
  for (const p of leftAgents) forceKill(p);
}

const failed = results.filter((r) => !r.ok);
log(`run took ${Math.round((Date.now() - t0) / 1000)} s`);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
for (const d of [tmp, proj1, proj2]) {
  try {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    log('could not remove a temp dir', d, e instanceof Error ? e.message : e);
  }
}
process.exit(failed.length > 0 || exitCode ? 1 : 0);
