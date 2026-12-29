// End-to-end check of the pluggable brains (Menu → Capacidades → Cérebro): an OpenAI-compatible API chosen in the real app.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/brain-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd, the real OS vault) on a temporary --data-dir (never the real
// %APPDATA%). The provider is "Personalizado" pointing at a fake Chat Completions server on 127.0.0.1 started by this script:
// NO external network, no paid API. The Claude side is the scripted test brain, so a silent fallback to Claude would be visible
// (the scripted brain would answer instead of the fake API). Needs a display and drives the real mouse/keyboard: run it only when
// the PC is idle (memory "Teste desktop com PC em uso"). Not part of `pnpm test`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-brain-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const runtime = path.join(dataDir, 'run', 'daemon.json');
/** `--data-dir` puts Electron's userData in `<dataDir>/desktop`. */
const userData = path.join(dataDir, 'desktop');

// A key made for this run only; it never leaves this machine (the fake server below is the only one that sees it).
const KEY = `sk-e2e-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}-SECRET`;

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The canvas window by its page URL: with the HUD window (hud.html) and the audio window around, `firstWindow()` can be any of them. */
async function canvasWindow(app) {
  await app.firstWindow();
  const until = Date.now() + 60_000;
  for (;;) {
    const page = app.windows().find((w) => w.url().includes('index.html'));
    if (page) return page;
    if (Date.now() > until) throw new Error('no canvas window (index.html) within 60 s');
    await new Promise((r) => setTimeout(r, 200));
  }
}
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

// ---- the fake provider (OpenAI Chat Completions over SSE, and /models) ----
const requests = []; // completion requests: { auth, body }
const modelCalls = []; // /models calls: the Authorization header
const fake = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const auth = req.headers.authorization;
    const deny = () => res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
    if (req.method === 'GET' && req.url === '/v1/models') {
      modelCalls.push(auth);
      if (auth !== `Bearer ${KEY}`) return deny();
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'fake-model' }, { id: 'fake-model-2' }] }));
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ auth, body });
      if (auth !== `Bearer ${KEY}`) return deny(); // a keyless request (after the key was removed) is refused: a PT-BR error must show
      const last = body.messages.at(-1);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = (d) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: d }] })}\n\n`);
      const text = typeof last.content === 'string' ? last.content : '';
      if (last.role === 'tool') delta({ content: 'resposta da API fake depois da ferramenta' });
      else if (text.includes('liste as sessões')) delta({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'mcp__jarbas__list_sessions', arguments: '{}' } }] });
      else delta({ content: `resposta da API fake ${requests.length}` });
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404).end();
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${fake.address().port}/v1`;
log('fake provider at', base);

const pids = new Map();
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
async function openFromIsland(page, name, title) {
  await expandIsland(page);
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
  await waitFor(async () => (await page.locator('[role="dialog"] h2').allInnerTexts()).includes(title), `${title} dialog`);
}
const pageText = (page) => page.evaluate(() => document.body.innerText);

/** Every file under the data dir (daemon database, logs, Electron profile): none may hold the key in plain text. */
function filesHoldingKey(dir) {
  const hits = [];
  const needle = Buffer.from(KEY);
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else {
        try {
          if (fs.statSync(full).size < 200 * 1024 * 1024 && fs.readFileSync(full).includes(needle)) hits.push(path.relative(dir, full));
        } catch {
          /* a file locked by a running process: skipped (the next scan, after close, reads it) */
        }
      }
    }
  };
  walk(dir);
  return hits;
}

let app = await launch();
let exitCode = 0;
try {
  let page = await canvasWindow(app);
  await connected(page);
  log('connected');

  // ---- 1. the dialog: choose Personalizado, address, model, key, test ----
  await openFromIsland(page, 'Cérebro', 'Cérebro');
  let dialog = page.locator('[role="dialog"]');
  const provider = dialog.getByRole('combobox', { name: 'Provedor' });
  await waitFor(async () => (await provider.inputValue()) === 'claude', 'dialog loaded on Claude');
  check('the dialog starts on Claude (assinatura)', (await provider.inputValue()) === 'claude');
  check('Claude shows no API notice', !(await dialog.innerText()).includes('vai para o provedor'));
  await provider.selectOption('custom');
  await waitFor(async () => (await dialog.getByLabel('Endereço').count()) === 1, 'address field for Personalizado');
  check('the API notice shows with an API provider', (await dialog.innerText()).includes('vai para o provedor'));
  const url = dialog.getByLabel('Endereço');
  await url.fill(base);
  await url.press('Enter');
  const modelBox = dialog.getByLabel('Modelo', { exact: true });
  await modelBox.fill('fake-model');
  await modelBox.press('Enter');
  const keyBox = dialog.getByLabel('Chave da API');
  await keyBox.fill(KEY);
  await dialog.getByRole('button', { name: 'Salvar chave' }).click();
  await waitFor(async () => (await dialog.getByText('chave definida', { exact: true }).count()) === 1, 'key saved');
  check('Salvar chave clears the field', (await keyBox.inputValue()) === '');
  check('the screen never holds the key after saving', !(await page.content()).includes(KEY) && !(await pageText(page)).includes(KEY));
  await dialog.getByRole('button', { name: 'Testar' }).click();
  await waitFor(async () => (await dialog.getByText('ok, 2 modelos').count()) === 1, 'test result');
  check('Testar lists the models of the fake provider', true);
  check('the daemon sent the key to /models (Bearer)', modelCalls.at(-1) === `Bearer ${KEY}`, String(modelCalls.length));
  check('the model list became suggestions', (await dialog.locator('datalist option').count()) === 2);
  // the screen edits a draft: nothing but "Usar este cérebro" makes the API the active brain (Brain.tsx useIt)
  const useBrain = dialog.locator('[data-ui="use-brain"]');
  const useHint = dialog.locator('[data-ui="use-brain-hint"]');
  check('before "Usar este cérebro" the API is a draft: ready, not active', (await useHint.innerText()) === 'Pronto para usar.' && (await useBrain.isEnabled()));
  await useBrain.click();
  await waitFor(async () => (await useHint.innerText()) === 'Este é o cérebro ativo agora.', 'API brain active');
  check('"Usar este cérebro" makes the API the active brain', !(await useBrain.isEnabled()));
  // a local address defaults to the compact profile (short prompt, read-only tools; commit 0f565b8): this check is about the full tool set, so the "Modo" select (local address only) goes to Completo
  const profile = dialog.getByRole('combobox', { name: 'Modo' });
  check('the Modo select shows for a local address, on Leve (compact) by default', (await profile.inputValue()) === 'compact');
  await profile.selectOption('full');
  await waitFor(async () => (await profile.inputValue()) === 'full', 'profile Completo');
  await page.screenshot({ path: path.join(shots, 'brain-dialog.png') });
  await page.keyboard.press('Escape');

  // ---- 2. a phrase through the API brain, with a read tool ----
  await say(page, 'olá, liste as sessões');
  await waitAnswer(page, /resposta da API fake depois da ferramenta/, 'answer after the tool');
  const first = requests[0];
  check('the fake provider got Authorization: Bearer <key>', first?.auth === `Bearer ${KEY}`);
  const names = (first?.body.tools ?? []).map((t) => t.function.name);
  // 1A.2: besides jarbas, the API brain also gets the desktop navegador server (navegador_* and pc_*); nothing else
  check('it got the jarbas tools (mcp__jarbas__*)', names.includes('mcp__jarbas__list_sessions'), names.slice(0, 3).join(','));
  check('it got the navegador/pc tools (mcp__navegador__*)', names.includes('mcp__navegador__navegador_ver'), names.filter((n) => n.startsWith('mcp__navegador__')).join(','));
  check('no tool outside jarbas and navegador', names.every((n) => n.startsWith('mcp__jarbas__') || n.startsWith('mcp__navegador__')), names.filter((n) => !/^mcp__(jarbas|navegador)__/.test(n)).join(','));
  check('the read tool ran and its result went back to the model', requests.length === 2 && requests[1].body.messages.some((m) => m.role === 'tool'));
  await page.screenshot({ path: path.join(shots, 'brain-answer.png') });

  // ---- 3. the key on disk: only ciphertext, in the vault file; nowhere else ----
  const vaultFile = path.join(userData, 'brain-secrets.json');
  check('brain-secrets.json exists', fs.existsSync(vaultFile));
  check('brain-secrets.json holds no plaintext key', fs.existsSync(vaultFile) && !fs.readFileSync(vaultFile, 'utf8').includes(KEY));
  const holders = filesHoldingKey(tmp);
  check('no file under the data dir (database, logs, profile) holds the key', holders.length === 0, holders.join(', '));

  // ---- 4. restart: the real vault decrypts it and the daemon gets it again, nothing typed ----
  await app.close();
  await waitFor(async () => !fs.existsSync(runtime), 'daemon exit before restart', 15_000);
  const before = requests.length;
  app = await launch();
  page = await canvasWindow(app);
  await connected(page);
  await say(page, 'e depois do reinício?');
  await waitAnswer(page, /resposta da API fake \d+/, 'answer after the restart');
  const afterRestart = requests.slice(before);
  check('after a restart the key reached the provider again without retyping', afterRestart.length >= 1 && afterRestart.every((r) => r.auth === `Bearer ${KEY}`));
  check(
    'the conversation resumed from its file (the earlier talk is in the first request)',
    afterRestart[0] !== undefined && JSON.stringify(afterRestart[0].body.messages).includes('liste as sessões'),
  );

  // ---- 5. remove the key: a clear PT-BR error (the dock shows the provider's 401 as "O provedor recusou a chave da API.", dock/model.ts), never a silent switch to Claude ----
  await openFromIsland(page, 'Cérebro', 'Cérebro');
  dialog = page.locator('[role="dialog"]');
  await waitFor(async () => (await dialog.getByRole('button', { name: 'Remover chave' }).count()) === 1, 'remove key button');
  await dialog.getByRole('button', { name: 'Remover chave' }).click();
  await waitFor(async () => (await dialog.getByText('sem chave', { exact: true }).count()) === 1, 'key removed');
  await page.keyboard.press('Escape');
  check('removing the key empties the vault entry', Object.keys(JSON.parse(fs.readFileSync(path.join(userData, 'brain-secrets.json'), 'utf8')).custom ?? {}).length === 0);
  const jbBefore = (await jarbasTexts(page)).length;
  await say(page, 'e sem a chave?');
  await waitFor(async () => (await pageText(page)).includes('O provedor recusou a chave da API.'), 'PT-BR refusal on screen', 30_000);
  check('without the key the PT-BR error is shown', (await pageText(page)).includes('O provedor recusou a chave da API.'));
  const jb = await jarbasTexts(page);
  // the panel may render older (API) answers lazily after the dialog closes, so the count is not compared: every answer
  // on screen must come from the fake API (the scripted Claude brain never says "API fake")
  check('no Jarbas answer came from another brain (no fallback to Claude)', jb.every((t) => t.includes('API fake')), JSON.stringify(jb.slice(jbBefore)));
  await page.screenshot({ path: path.join(shots, 'brain-no-key.png') });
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
  for (const [, p] of pids) forceKill(p);
  // after the close nothing holds a lock: the final scan reads every file, the database and the logs included
  const holders = filesHoldingKey(tmp);
  check('after closing, no file under the data dir holds the key', holders.length === 0, holders.join(', '));
  await new Promise((r) => fake.close(() => r()));
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
