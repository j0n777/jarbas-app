// End-to-end check of Plan 3S-2 (external sessions), spec §4, with a fake home (JARBAS_TEST_HOME), the fake claude
// agent (JARBAS_TEST_AGENTS=fake: a Node script that records its argv) and the scripted brain (deterministic summary).
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/external-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir (never the real %APPDATA%, never
// the real ~/.claude or ~/.codex). Needs a display; not part of `pnpm test`.
//
// Scenario: the fake home holds one Claude Code session and one Codex rollout (cwd = a temp project outside the
// jarbas-e2e-* tree) → the dialog lists both (Codex: hand-off only, no CLI) → "Continuar no Jarbas" on the Claude one:
// a running claude session appears and the fake agent received `--resume <id>` → "Resumir e transferir…": the scripted
// summary, edited → "Criar tarefa": the task has the summary as notes → "Abrir sessão com Claude Code": a second
// session whose argv carries the flattened summary → "Importar exportação do claude.ai…": the conversation lists in
// the chat tab and summarizes → (Item 0) the banner's "Conhecer todas (recomendado)" turns the persistent index on, and
// "Renomear…" gives a session an alias that the listing answers (the tool's own title stays) → the audit holds codes
// only; the fake home is byte-for-byte untouched.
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
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-external-shots'));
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

const UUID_A = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const UUID_B = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const CHAT_UUID = '9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-external-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
/** The stand-in for `~` (the daemon takes JARBAS_TEST_HOME only with a temporary data dir). */
const home = path.join(tmp, 'home');
/** The sessions' cwd: OUTSIDE the jarbas-e2e-* tree (such folders are ignored by the scan, by design). */
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-proj-'));
const claudeDir = path.join(home, '.claude', 'projects', encodeClaudeProjectDir(proj));
fs.mkdirSync(claudeDir, { recursive: true });
fs.writeFileSync(
  path.join(claudeDir, `${UUID_A}.jsonl`),
  [
    line({ type: 'queue-operation', sessionId: UUID_A, timestamp: '2026-10-01T12:00:00.000Z' }),
    line({ type: 'user', sessionId: UUID_A, cwd: proj, timestamp: '2026-10-01T12:00:01.000Z', message: { role: 'user', content: 'Corrige o login do app' } }),
    line({ type: 'assistant', timestamp: '2026-10-01T12:00:02.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'auth.ts' } }] } }),
    line({ type: 'user', timestamp: '2026-10-01T12:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'TOKEN=segredo' }] } }),
    line({ type: 'assistant', timestamp: '2026-10-01T12:00:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Corrigido em auth.ts' }] } }),
  ].join(''),
);
const codexDir = path.join(home, '.codex', 'sessions', '2026', '10', '02');
fs.mkdirSync(codexDir, { recursive: true });
fs.writeFileSync(
  path.join(codexDir, `rollout-2026-10-02T09-00-00-${UUID_B}.jsonl`),
  [
    line({ type: 'session_meta', timestamp: '2026-10-02T09:00:00.000Z', payload: { id: UUID_B, cwd: proj, originator: 'codex_cli_rs', cli_version: '0.50.0' } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Adiciona testes ao parser' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Adicionei.' }] } }),
  ].join(''),
);
const exportFile = path.join(tmp, 'conversations.json');
fs.writeFileSync(
  exportFile,
  JSON.stringify([
    {
      uuid: CHAT_UUID,
      name: 'Plano do site',
      created_at: '2026-09-30T10:00:00.000Z',
      updated_at: '2026-10-01T10:00:00.000Z',
      chat_messages: [
        { uuid: 'm1', sender: 'human', text: 'faz o plano do site', created_at: '2026-09-30T10:00:00.000Z' },
        { uuid: 'm2', sender: 'assistant', text: 'pronto', created_at: '2026-09-30T10:00:05.000Z' },
      ],
    },
  ]),
);
const exportBefore = sha(exportFile);
const homeBefore = snapshot(home);
const runtime = path.join(dataDir, 'run', 'daemon.json');
const fakeLog = path.join(dataDir, 'fake-agent.log');
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'JARBAS_TEST_HUD' || !k.toUpperCase().startsWith('JARBAS_')));

// Positive controls for the snapshot: a content-only change (same size, same mtime) and a new file both show.
{
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-snap-'));
  const f = path.join(probe, 'a.txt');
  fs.writeFileSync(f, 'abc');
  const st = fs.statSync(f);
  const before = snapshot(probe);
  fs.writeFileSync(f, 'abd');
  fs.utimesSync(f, st.atime, st.mtime);
  const contentOnly = snapshot(probe);
  fs.writeFileSync(path.join(probe, 'b.txt'), '');
  const added = snapshot(probe);
  fs.rmSync(probe, { recursive: true, force: true });
  check('(control) the home snapshot sees a same-size same-mtime content change and a new file', before !== contentOnly && contentOnly !== added);
}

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
/** The native picker (folder or file), replaced in main: the next pick answers `target`. */
const stubPicker = (app, target) =>
  app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
  }, target);
/** pick-folder from the page (so register_project is allowed for that folder), then register_project. */
async function registerProject(app, page, root, name) {
  await stubPicker(app, root);
  await page.evaluate(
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
  return request(page, { type: 'register_project', root, name });
}
function auditRows() {
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
  try {
    return db
      .prepare('SELECT id, actor, action, detail FROM audit ORDER BY id')
      .all()
      .map((r) => ({
        ...r,
        d: (() => {
          try {
            return JSON.parse(r.detail);
          } catch {
            return undefined;
          }
        })(),
      }));
  } finally {
    db.close();
  }
}
const rowsOf = (action, rows = auditRows()) => rows.filter((r) => r.action === action);
/** Rows of one table of jarbas.db (read-only). */
function dbCount(table) {
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  } finally {
    db.close();
  }
}
/** Pids of the running fake agents, found by their own argv (the script path). */
const agentsLeft = () => {
  const r = win32
    ? spawnSync('powershell.exe', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.Name -ne 'powershell.exe' -and $_.CommandLine -like '*fake-agent.mjs*' } | ForEach-Object { $_.ProcessId }"], { encoding: 'utf8', windowsHide: true })
    : spawnSync('pgrep', ['-f', 'fake-agent.mjs'], { encoding: 'utf8' });
  return (r.stdout ?? '').split(/\s+/).filter(Boolean).map(Number);
};
const fakeLaunches = () => (fs.existsSync(fakeLog) ? fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// ---- renderer helpers ----
const dialog = (page) => page.locator('[role="dialog"][aria-modal="true"]');
const dialogTitle = (page) => dialog(page).locator('h2').innerText().catch(() => '');
const button = (page, name) => dialog(page).getByRole('button', { name, exact: true });
const tab = (page, name) => dialog(page).getByRole('tab', { name, exact: true });
const rows = (page) => dialog(page).getByRole('option');
/** The selected session takes the list's place: back to it. */
const toList = (page) => button(page, '← Voltar').click();
/** The command, the link and "Renomear…" are under "Detalhes". */
const openDetails = (page) => dialog(page).locator('summary', { hasText: 'Detalhes' }).click();
const shot = (page, name) => page.screenshot({ path: path.join(shots, name) });
async function openExternal(page) {
  if ((await dialogTitle(page)) === 'Sessões externas') return;
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Sessões externas', exact: true }).click();
  await waitFor(async () => (await dialogTitle(page)) === 'Sessões externas', 'external dialog');
}
async function closeDialog(page) {
  if ((await dialog(page).count()) === 0) return;
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog(page).count()) === 0, 'dialog closed');
}
const sessionsOf = async (page) => {
  const r = await request(page, { type: 'list_sessions' });
  return r.ok ? r.result.filter((s) => s.role === 'worker') : [];
};

let app;
let importedId;
let exitCode = 0;
const t0 = Date.now();
try {
  app = await launch();
  // the canvas by its URL: with the HUD or the audio window around, firstWindow() can be any of them
  await app.firstWindow();
  let page;
  for (const until = Date.now() + 60_000; !(page = app.windows().find((w) => w.url().includes('index.html'))); ) {
    if (Date.now() > until) throw new Error('no canvas window (index.html) within 60 s');
    await new Promise((r) => setTimeout(r, 200));
  }
  const first = await connected(page);
  log('connected', first?.pid);
  check('the fake home was never written at start', snapshot(home) === homeBefore);

  // ---- 1. the listing: Claude (resumable), Codex (hand-off only), nothing of our own ----
  {
    await openExternal(page);
    await waitFor(async () => (await rows(page).count()) === 1, 'claude row');
    const row = await rows(page).first().innerText();
    const claudeBytes = fs.statSync(path.join(claudeDir, `${UUID_A}.jsonl`)).size;
    check(
      'the Claude tab lists the fixture session with its title, folder, last activity and file size (never a head-only message count)',
      row.includes('Corrige o login do app') && row.includes(path.basename(proj)) && row.includes('última atividade') && row.includes(`${claudeBytes} B`) && !row.includes('mensage'),
      row.replace(/\n/g, ' '),
    );
    check('…tools and tool results never show (the token of the tool_result is not on screen)', !(await dialog(page).innerText()).includes('segredo'));
    // the resume key: the session id, shown as the command that resumes it in Claude Code, with "Copiar comando"
    await rows(page).first().click();
    await openDetails(page);
    const resumeKey = dialog(page).locator('[data-ui="external-resume"]');
    await waitFor(async () => (await resumeKey.count()) === 1, 'resume command shown');
    check('the selected Claude session shows `claude --resume <id>` and "Copiar comando"', (await resumeKey.innerText()).includes(`claude --resume ${UUID_A}`) && (await button(page, 'Copiar comando').count()) === 1, (await resumeKey.innerText()).replace(/\n/g, ' '));
    // the clipboard and the browser are main's; replaced here so the test never touches the real ones
    const stubbed = await app.evaluate(({ clipboard, shell }) => {
      globalThis.__e2eCopied = [];
      globalThis.__e2eOpened = [];
      clipboard.writeText = (t) => void globalThis.__e2eCopied.push(t);
      shell.openExternal = async (u) => void globalThis.__e2eOpened.push(u);
      return clipboard.writeText.toString().includes('__e2eCopied') && shell.openExternal.toString().includes('__e2eOpened');
    });
    check('(setup) main\'s clipboard and openExternal are stubbed', stubbed === true);
    if (stubbed === true) {
      await button(page, 'Copiar comando').click();
      const copied = await waitFor(async () => {
        const c = await app.evaluate(() => globalThis.__e2eCopied);
        return c.length > 0 ? c : undefined;
      }, 'command copied');
      check('"Copiar comando" makes main copy exactly `claude --resume <id>` (built from the id in main)', JSON.stringify(copied) === JSON.stringify([`claude --resume ${UUID_A}`]), JSON.stringify(copied));
      check('…with the "Comando copiado." notice', (await dialog(page).innerText()).includes('Comando copiado.'));
    }
    await toList(page);
    await tab(page, 'Codex').click();
    await waitFor(async () => (await rows(page).count()) === 1 && (await rows(page).first().innerText()).includes('Adiciona'), 'codex row');
    const codexRow = await rows(page).first().innerText();
    check('the Codex tab lists the rollout as hand-off only (no codex CLI on this machine)', codexRow.includes('Adiciona testes ao parser') && codexRow.includes('só transferir'), codexRow.replace(/\n/g, ' '));
    await rows(page).first().click();
    check('…"Continuar no Jarbas" is not offered for it, with the reason', (await button(page, 'Continuar no Jarbas').count()) === 0 && (await dialog(page).innerText()).includes('só transferir (resumo)'));
    await toList(page);
    await tab(page, 'opencode').click();
    await waitFor(async () => (await dialog(page).innerText()).includes('Nenhuma sessão encontrada.'), 'opencode empty');
    check('the opencode tab is empty (no storage in the fake home)', (await rows(page).count()) === 0);
    await shot(page, '3s2-list.png');
  }

  // ---- 2. continue the Claude session: the fake agent receives --resume <id> ----
  {
    check('(control) no fake agent ran before "Continuar no Jarbas"', fakeLaunches().length === 0);
    await tab(page, 'Claude Code').click();
    await waitFor(async () => (await rows(page).count()) === 1 && (await rows(page).first().innerText()).includes('Corrige'), 'claude row again');
    await rows(page).first().click();
    await waitFor(async () => !(await button(page, 'Continuar no Jarbas').isDisabled()), 'continue enabled');
    await button(page, 'Continuar no Jarbas').click();
    await waitFor(async () => (await dialog(page).count()) === 0, 'dialog closed after import', 30_000);
    const session = await waitFor(async () => (await sessionsOf(page)).find((s) => s.preset === 'claude'), 'imported session listed');
    importedId = session.id;
    check('import_session created a claude session on the session cwd with the detected title', session.projectRoot === proj && session.title === 'Corrige o login do app' && session.kind === 'pty', JSON.stringify({ root: session.projectRoot, title: session.title }));
    check(
      '…and keeps its external origin (the resume key and the title in Claude Code) with the session',
      JSON.stringify(session.externalOrigin) === JSON.stringify({ provider: 'claude', externalId: UUID_A, title: 'Corrige o login do app' }),
      JSON.stringify(session.externalOrigin),
    );
    const running = await reached(async () => (await sessionsOf(page)).find((s) => s.id === session.id)?.status === 'running', 'imported session running', 30_000);
    check('…and it is running (the fake agent started)', !!running);
    const launches = await waitFor(() => (fakeLaunches().length >= 1 ? fakeLaunches() : undefined), 'fake agent launched');
    const argv = launches[0].argv;
    check('the fake claude received `--resume <id>` plus the Jarbas hook settings (never a start without resume)', launches.length === 1 && argv.includes('--resume') && argv[argv.indexOf('--resume') + 1] === UUID_A && argv.includes('--settings') && argv.includes('--permission-mode'), argv.join(' '));
    const win = page.locator('[data-window]', { hasText: 'Corrige o login do app' });
    await waitFor(async () => (await win.count()) === 1, 'session window on the canvas');
    check('the imported session has a window on the canvas', (await win.count()) === 1);
    const imported = rowsOf('session_imported');
    check('audited session_imported {provider: claude} (exactly that)', imported.length === 1 && JSON.stringify(imported[0].d) === JSON.stringify({ provider: 'claude' }), JSON.stringify(imported.map((r) => r.d)));
    await shot(page, '3s2-imported.png');
  }

  // ---- 3. hand-off: the scripted summary, edited, becomes a task ----
  {
    await openExternal(page);
    await waitFor(async () => (await rows(page).count()) === 1, 'claude row for handoff');
    await rows(page).first().click();
    await button(page, 'Resumir e transferir…').click();
    const area = dialog(page).getByLabel('Resumo para transferir');
    await waitFor(async () => (await area.count()) === 1 && (await area.inputValue()).includes('[resumo de teste]'), 'summary shown', 60_000);
    const summaryText = await area.inputValue();
    check('the summary comes from the scripted summarizer over the transcript (first user line as the objective)', summaryText.includes('Objetivo: Corrige o login do app'), summaryText.slice(0, 120));
    check('…the excerpt summarized had the tool result omitted (its size says so)', /sobre \d+ caracteres/.test(summaryText) && Number(/sobre (\d+) caracteres/.exec(summaryText)[1]) === 'Usuário: Corrige o login do app\n\nAssistente: Corrigido em auth.ts'.length, summaryText);
    check('(control) no task exists before "Criar tarefa"', !((await request(page, { type: 'list_tasks' })).result ?? []).some((t) => t.title === 'Corrige o login do app'));
    await area.fill(`${summaryText}\nObservação: revisado no e2e`);
    await button(page, 'Só criar tarefa').click();
    await waitFor(async () => /Tarefa T\d+ criada/.test(await dialog(page).innerText()), 'task created notice', 20_000);
    check('…"Só criar tarefa" stays disabled after success (no duplicate)', await button(page, 'Só criar tarefa').isDisabled());
    const tasks = (await request(page, { type: 'list_tasks' })).result ?? [];
    const task = tasks.find((t) => t.title === 'Corrige o login do app');
    check('"Criar tarefa" created exactly one task with the session title', !!task && tasks.filter((t) => t.title === 'Corrige o login do app').length === 1, JSON.stringify(tasks.map((t) => t.title)));
    const detail = task ? (await request(page, { type: 'get_task', id: task.id })).result : undefined;
    // get_task notes are oldest first; the daemon's own "tarefa criada" note (author sistema) always comes first.
    const userNotes = (detail?.notes ?? []).filter((n) => n.author === 'user');
    check(
      '…with its origin as the first user note (title + `claude --resume <id>`), then the edited summary (after the system note)',
      !!detail &&
        detail.notes[0]?.author === 'sistema' &&
        userNotes.length >= 2 &&
        userNotes[0].text === `Origem: Claude Code — “Corrige o login do app” — retomar: claude --resume ${UUID_A}` &&
        userNotes[1].text.startsWith('[resumo de teste]') &&
        userNotes.map((n) => n.text).join('\n').includes('Observação: revisado no e2e'),
      JSON.stringify(detail?.notes.map((n) => `${n.author}:${n.text.slice(0, 90)}`)),
    );
    const created = rowsOf('task_created').filter((r) => r.d?.taskId === task?.id);
    check('audited task_created with a note count only', created.length === 1 && created[0].d.notes === userNotes.length && !created[0].detail.includes('resumo'), JSON.stringify(created.map((r) => r.d)));
    const handoffs = rowsOf('handoff_summary');
    check('audited handoff_summary {provider, chars} (counts only)', handoffs.length === 1 && Object.keys(handoffs[0].d).sort().join(',') === 'chars,provider' && handoffs[0].d.provider === 'claude', JSON.stringify(handoffs.map((r) => r.d)));
    await shot(page, '3s2-summary.png');
  }

  // ---- 4. open a new session with the summary as the initial prompt (a registered project is needed) ----
  {
    await closeDialog(page);
    const reg = await registerProject(app, page, proj, 'proj-e2e');
    check('(setup) the session folder is registered as a project', reg.ok === true, JSON.stringify(reg.error ?? ''));
    await openExternal(page);
    await waitFor(async () => (await rows(page).count()) === 1, 'claude row for spawn');
    await rows(page).first().click();
    await button(page, 'Resumir e transferir…').click();
    const area = dialog(page).getByLabel('Resumo para transferir');
    await waitFor(async () => (await area.count()) === 1 && (await area.inputValue()).includes('[resumo de teste]'), 'summary shown again', 60_000);
    await dialog(page).getByLabel('Abrir com').selectOption('claude');
    await waitFor(async () => (await dialog(page).getByLabel('Projeto').inputValue()) !== '', 'project selected');
    await button(page, 'Abrir sessão com Claude Code').click();
    await waitFor(async () => (await dialog(page).count()) === 0, 'dialog closed after spawn', 30_000);
    const two = await waitFor(async () => {
      const s = await sessionsOf(page);
      return s.filter((x) => x.preset === 'claude').length === 2 ? s : undefined;
    }, 'second claude session');
    check('"Abrir sessão com Claude Code" spawned a second claude session on the project', two.filter((s) => s.preset === 'claude').every((s) => s.projectRoot.toLowerCase() === proj.toLowerCase()));
    const launches = await waitFor(() => (fakeLaunches().length >= 2 ? fakeLaunches() : undefined), 'second fake launch');
    const argv = launches[1].argv;
    const prompt = argv[argv.indexOf('--') + 1] ?? '';
    check('(control) the process sweep sees both running fake agents', (await reached(async () => agentsLeft().length >= 2, 'two fake agents visible', 10_000)) !== false, agentsLeft().join(','));
    check('…its argv carries the summary flattened to one line as the positional prompt (no --resume)', launches.length === 2 && !argv.includes('--resume') && argv.includes('--') && prompt.startsWith('[resumo de teste] · Objetivo: Corrige o login do app') && !/[\r\n"%!]/.test(prompt), prompt.slice(0, 120));
    // Decided 2026-11-02: the summary is in NO audit row. The launch-input row of the new session (send_input via launch)
    // still exists, but for a hand-off it carries only `chars`, never the text.
    const spawned = two.find((s) => s.preset === 'claude' && s.id !== importedId);
    check(
      '…and the new session keeps where the summary came from (its external origin)',
      JSON.stringify(spawned?.externalOrigin) === JSON.stringify({ provider: 'claude', externalId: UUID_A, title: 'Corrige o login do app' }),
      JSON.stringify(spawned?.externalOrigin),
    );
    const withSummary = auditRows().filter((r) => r.detail.includes('resumo de teste'));
    check('…the summary text is in no audit row at all', withSummary.length === 0, JSON.stringify(withSummary.map((r) => `${r.actor}:${r.action}:${r.detail.slice(0, 120)}`)));
    const launchRows = auditRows().filter((r) => r.action === 'send_input' && r.d?.via === 'launch' && r.d?.sessionId === spawned?.id);
    check(
      '…the launch input of the new session records only its size (chars)',
      launchRows.length === 1 && launchRows[0].actor === 'user' && typeof launchRows[0].d?.chars === 'number' && launchRows[0].d.chars > 0 && !('text' in launchRows[0].d),
      JSON.stringify(launchRows.map((r) => r.detail)),
    );
  }

  // ---- 5. the claude.ai export: picked in main, listed in the chat tab, summarized ----
  {
    await stubPicker(app, exportFile);
    await openExternal(page);
    await tab(page, 'claude.ai (chat)').click();
    await waitFor(async () => (await dialog(page).innerText()).includes('Importe seu arquivo para ver as conversas.'), 'chat tab empty before the import');
    check('(control) the chat tab is empty before the import', (await rows(page).count()) === 0);
    await button(page, 'Importar exportação do claude.ai…').click();
    const counted = await reached(async () => (await dialog(page).innerText()).includes('1 conversa importada'), 'chat export imported', 20_000);
    check('"Importar exportação do claude.ai…" reads the picked file in main and registers 1 conversation', !!counted, await dialog(page).innerText().catch(() => ''));
    await waitFor(async () => (await rows(page).count()) === 1, 'chat row');
    const row = await rows(page).first().innerText();
    check('the chat tab lists the conversation by its name, its exact message count, hand-off only', row.includes('Plano do site') && row.includes('2 mensagens') && row.includes('só transferir'), row.replace(/\n/g, ' '));
    await rows(page).first().click();
    check('…"Continuar no Jarbas" is not offered for a chat conversation', (await button(page, 'Continuar no Jarbas').count()) === 0);
    await openDetails(page);
    const chatLink = dialog(page).locator('[data-ui="external-chat-link"]');
    check('…its claude.ai link is shown (built from the export uuid), with "Abrir no navegador" and "Copiar link"', (await chatLink.count()) === 1 && (await chatLink.innerText()).includes(`https://claude.ai/chat/${CHAT_UUID}`) && (await button(page, 'Abrir no navegador').count()) === 1 && (await button(page, 'Copiar link').count()) === 1);
    const stubbedNow = await app.evaluate(({ clipboard, shell }) => clipboard.writeText.toString().includes('__e2eCopied') && shell.openExternal.toString().includes('__e2eOpened'));
    if (stubbedNow === true) {
      await button(page, 'Abrir no navegador').click();
      await button(page, 'Copiar link').click();
      const got = await waitFor(async () => {
        const r = await app.evaluate(() => ({ opened: globalThis.__e2eOpened, copied: globalThis.__e2eCopied }));
        return r.opened.length > 0 && r.copied.length > 1 ? r : undefined;
      }, 'link opened and copied');
      check('"Abrir no navegador" makes main open exactly https://claude.ai/chat/<uuid>', JSON.stringify(got.opened) === JSON.stringify([`https://claude.ai/chat/${CHAT_UUID}`]), JSON.stringify(got.opened));
      check('"Copiar link" makes main copy exactly that link', got.copied.at(-1) === `https://claude.ai/chat/${CHAT_UUID}`, JSON.stringify(got.copied));
      // the renderer cannot make main open anything else: a forged message is refused by the schema or by main
      await page.evaluate(() => {
        window.jarbas.send({ type: 'external_open_chat', externalId: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d' });
      });
      await page.evaluate(() => {
        try {
          window.jarbas.send({ type: 'external_open_chat', externalId: 'x', url: 'https://evil.example' });
        } catch {
          /* refused by the preload */
        }
      });
      await new Promise((r) => setTimeout(r, 500));
      check('…a forged open (an id not in the export, or extra fields) opens nothing', (await app.evaluate(() => globalThis.__e2eOpened.length)) === 1);
    } else check('(setup) main stubs still in place for the link checks', false);
    await button(page, 'Resumir e transferir…').click();
    const area = dialog(page).getByLabel('Resumo para transferir');
    await waitFor(async () => (await area.count()) === 1 && (await area.inputValue()).includes('Objetivo: faz o plano do site'), 'chat summary', 60_000);
    check('the chat conversation summarizes from the registered excerpt', (await area.inputValue()).startsWith('[resumo de teste]'));
    const reg = rowsOf('chat_export_registered');
    check('audited chat_export_registered {conversations, replace} only', reg.length === 1 && JSON.stringify(reg[0].d) === JSON.stringify({ conversations: 1, replace: true }), JSON.stringify(reg.map((r) => r.d)));
    check('the export file was only read, never copied under the data dir', !fs.readdirSync(dataDir, { recursive: true }).some((n) => String(n).includes('conversations')));
    check('…and the export file itself is unchanged', sha(exportFile) === exportBefore);
    await shot(page, '3s2-chat.png');
    await closeDialog(page);
  }

  // ---- 5b. Item 0: the persistent index (the banner's consent) and the user's alias ("Renomear…") ----
  {
    const banner = dialog(page).locator('[data-ui="external-index-banner"]');
    await openExternal(page);
    await tab(page, 'Claude Code').click();
    await waitFor(async () => (await banner.count()) === 1, 'index banner');
    check('while the index is off the dialog offers it: "O Jarbas ainda não conhece todas as suas sessões." + "Conhecer todas (recomendado)"', (await banner.innerText()).includes('O Jarbas ainda não conhece todas as suas sessões.') && (await button(page, 'Conhecer todas (recomendado)').count()) === 1);
    check('(control) nothing is persisted before the consent', ((await request(page, { type: 'get_external_index' })).result ?? {}).mode === 'off' && dbCount('external_index') === 0);
    await shot(page, 'item0-external-banner.png');
    await button(page, 'Conhecer todas (recomendado)').click();
    await waitFor(async () => (await banner.count()) === 0, 'banner gone');
    const indexed = await reached(async () => {
      const s = (await request(page, { type: 'get_external_index' })).result;
      return s?.mode === 'all' && !s.scanning && s.total >= 2;
    }, 'index filled', 30_000);
    check('"Conhecer todas (recomendado)" sets the scope to all, the banner goes and the index fills (Claude + Codex)', !!indexed && dbCount('external_index') === 2, `${dbCount('external_index')} rows`);
    check('…audited external_index_mode {mode: "all", folders: 0}', JSON.stringify(rowsOf('external_index_mode').map((r) => r.d)) === JSON.stringify([{ mode: 'all', folders: 0 }]), JSON.stringify(rowsOf('external_index_mode').map((r) => r.d)));
    await tab(page, 'Codex').click();
    await tab(page, 'Claude Code').click();
    await waitFor(async () => (await rows(page).count()) === 1 && (await rows(page).first().innerText()).includes('Corrige'), 'claude row from the index');
    check('the Claude tab still lists the session (now served by the index), with the tool\'s own title', (await rows(page).first().innerText()).includes('Corrige o login do app'), (await rows(page).first().innerText()).replace(/\n/g, ' '));
    await rows(page).first().click();
    await openDetails(page);
    await button(page, 'Renomear…').click();
    await dialog(page).getByRole('textbox', { name: /Apelido/ }).fill('E-book  de  receitas');
    await button(page, 'Salvar').click();
    await waitFor(async () => (await dialog(page).locator('h3').innerText()).includes('E-book de receitas'), 'alias saved');
    await toList(page);
    await waitFor(async () => (await rows(page).first().innerText()).includes('E-book de receitas'), 'alias shown');
    const rowText = await rows(page).first().innerText();
    check('"Renomear…" → "Salvar" shows the alias as the name (spaces collapsed) with the tool\'s title kept in the background', rowText.includes('E-book de receitas') && rowText.includes('apelido') && rowText.includes('título na ferramenta: Corrige o login do app'), rowText.replace(/\n/g, ' '));
    await shot(page, 'item0-external-alias.png');
    const listed = (await request(page, { type: 'list_external_sessions', provider: 'claude' })).result ?? [];
    check('list_external_sessions answers the alias and still the original title', listed.length === 1 && listed[0].alias === 'E-book de receitas' && listed[0].title === 'Corrige o login do app', JSON.stringify(listed.map((s) => [s.alias, s.title])));
    const renamed = rowsOf('rename_external');
    check('audited rename_external {provider, chars} (counts only, never the name)', renamed.length === 1 && JSON.stringify(renamed[0].d) === JSON.stringify({ provider: 'claude', chars: 'E-book de receitas'.length }), JSON.stringify(renamed.map((r) => r.d)));
    await closeDialog(page); // (the alias never reaches the tool's folders: the fake home is compared byte for byte below)
  }

  // ---- 6. the audit holds codes and counts only; the fake home is untouched ----
  {
    const ours = auditRows().filter((r) => ['session_imported', 'handoff_summary', 'chat_export_registered', 'external_refused'].includes(r.action));
    const counts = {};
    for (const r of ours) counts[r.action] = (counts[r.action] ?? 0) + 1;
    // one import; three summaries (the task, the new session, the chat conversation); one registration; no refusal
    const sorted = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))));
    check('exactly the expected external-session audit rows (no refusal)', sorted(counts) === sorted({ session_imported: 1, handoff_summary: 3, chat_export_registered: 1 }), sorted(counts));
    const KEYS = { session_imported: 'provider', handoff_summary: 'chars,provider', chat_export_registered: 'conversations,replace' };
    check('every such row has exactly its keys', ours.every((r) => Object.keys(r.d ?? {}).sort().join(',') === KEYS[r.action]), JSON.stringify(ours.map((r) => r.detail)));
    const leaks = (r) => /Corrige|Plano|segredo|auth\.ts|[\\/]/.test(r.detail) || r.detail.includes(path.basename(tmp)) || r.detail.includes(path.basename(proj)) || r.detail.includes(UUID_A) || r.detail.includes(CHAT_UUID);
    check('(control) the leak test flags a row with a title or a path', leaks({ detail: '{"title":"Corrige o login"}' }) && leaks({ detail: JSON.stringify({ cwd: proj }) }));
    const leaky = ours.filter(leaks);
    check('no such row carries a title, a path, a file name, an id or transcript text', leaky.length === 0, JSON.stringify(leaky.map((r) => r.detail)));
    check('the fake home is byte-for-byte untouched (names, sizes, mtimes, sha256)', snapshot(home) === homeBefore);
    check('nothing new under the fake home', fs.readdirSync(home).sort().join(',') === '.claude,.codex');
  }
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  try {
    const page = app?.windows()[0];
    if (page) await shot(page, '3s2-final.png').catch(() => {});
  } catch {
    /* best effort */
  }
  await app?.close().catch(() => {});
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
  check('daemon exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  check('no tracked process left', !!dead, [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`).join(','));
  for (const [, p] of pids) forceKill(p);
  // The fake agents (children of the daemon's PTYs): none may outlive the app.
  const noAgent = await reached(async () => agentsLeft().length === 0, 'fake agents exit', 15_000);
  const leftAgents = noAgent ? [] : agentsLeft();
  check('no fake agent process left', !!noAgent, leftAgents.join(','));
  for (const p of leftAgents) forceKill(p);
}

const failed = results.filter((r) => !r.ok);
log(`run took ${Math.round((Date.now() - t0) / 1000)} s`);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
for (const d of [tmp, proj]) {
  try {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    log('could not remove a temp dir', d, e instanceof Error ? e.message : e);
  }
}
process.exit(failed.length > 0 || exitCode ? 1 : 0);
