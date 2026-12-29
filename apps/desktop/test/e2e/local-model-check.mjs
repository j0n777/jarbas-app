// End-to-end check of "Modelo local" (Menu → Capacidades → Cérebro): download a pinned runtime and model, start the managed server, make it the brain.
//
//   pnpm --filter @jarbas/desktop exec electron-vite build && JARBAS_TEST_HUD=single node apps/desktop/test/e2e/local-model-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir (never the real %APPDATA%) with a FAKE runtime
// (JARBAS_TEST_LOCAL_MODEL=fake, only honoured with a temporary data dir: main/local-model/fake-gate.ts):
//   - the hardware and the catalog are a fixture (an "AMD" card with 8 GB, three tiny "models");
//   - the models and the "llama.cpp runtime" zip are served by a local HTTP server on 127.0.0.1 (a few kB, real SHA-256);
//   - the zip holds fixtures/local-model/fake-llama-server.mjs, which the app launches INSTEAD of llama-server.exe (run by the Electron
//     binary as Node) and which answers /health, /props, /v1/models and a canned streamed /v1/chat/completions.
// NO real download, NO real model, NO external network. The Claude side is the scripted test brain. Needs a display and drives the
// real mouse/keyboard like the other suites: run it only when the PC is idle. Not part of `pnpm test` and not in run-all.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const t0 = Date.now();
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-local-model-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const runtime = path.join(dataDir, 'run', 'daemon.json');
const localDir = path.join(dataDir, 'local-model');
const TAG = 'tfake';
const runtimeFolder = path.join(localDir, 'runtime', `${TAG}-vulkan`);
const pidFile = path.join(runtimeFolder, 'fake-llama-server.pid');
const argsFile = path.join(runtimeFolder, 'fake-llama-server.args.json');
const requestsFile = path.join(runtimeFolder, 'fake-llama-server.requests.jsonl');

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function canvasWindow(app) {
  await app.firstWindow();
  const until = Date.now() + 60_000;
  for (;;) {
    const page = app.windows().find((w) => w.url().includes('index.html'));
    if (page) return page;
    if (Date.now() > until) throw new Error('no canvas window (index.html) within 60 s');
    await sleep(200);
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
const readPid = () => {
  try {
    return Number(fs.readFileSync(pidFile, 'utf8'));
  } catch {
    return undefined;
  }
};
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// ---- the fixture: runtime zip (the fake llama-server), three tiny "models" ----
const serverSrc = path.join(appDir, 'test', 'fixtures', 'local-model', 'fake-llama-server.mjs');
const zipDir = path.join(tmp, 'zip-src');
fs.mkdirSync(zipDir, { recursive: true });
fs.copyFileSync(serverSrc, path.join(zipDir, 'fake-llama-server.mjs'));
const zipPath = path.join(tmp, 'runtime.zip');
const tarExe = win32 ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const made = spawnSync(tarExe, win32 ? ['-a', '-cf', zipPath, '-C', zipDir, 'fake-llama-server.mjs'] : ['-cf', zipPath, '-C', zipDir, 'fake-llama-server.mjs'], { encoding: 'utf8' });
if (made.status !== 0 || !fs.existsSync(zipPath)) throw new Error(`could not build the runtime zip: ${made.stderr}`);
const zipBytes = fs.readFileSync(zipPath);
const blob = (seed, n) => Buffer.from(Array.from({ length: n }, (_, i) => (seed.charCodeAt(i % seed.length) + i) & 0xff));
const files = {
  'fake-a.gguf': blob('a', 4096), // downloaded slowly, so the progress is visible
  'fake-b.gguf': blob('b', 5120),
  'fake-c.gguf': blob('c', 6144), // its catalog hash is wrong: the download must be refused
};
const hits = { zip: 0, models: [] };
const fixture = http.createServer((req, res) => {
  if (req.url === '/runtime.zip') {
    hits.zip++;
    return res.writeHead(200, { 'content-type': 'application/zip', 'content-length': zipBytes.length }).end(zipBytes);
  }
  const name = decodeURIComponent((req.url ?? '').replace(/^\/models\//, ''));
  const body = files[name];
  if (!body) return res.writeHead(404).end();
  hits.models.push(name);
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
  if (name !== 'fake-a.gguf') return res.end(body);
  let at = 0;
  const step = () => {
    if (at >= body.length) return res.end();
    res.write(body.subarray(at, at + 1024));
    at += 1024;
    setTimeout(step, 450);
  };
  step();
});
await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${fixture.address().port}`;
log('fixture at', origin);

const model = (id, label, file, params, sha) => ({ id, label, repo: 'fixture/fake', file, revision: 'r1', sha256: sha, bytes: files[file].length, url: `${origin}/models/${file}`, contextTrain: 32768, kvMbPerToken: 0.03, params, license: 'test', publisher: 'official', unfiltered: false });
const asset = { name: 'runtime.zip', bytes: zipBytes.length, sha256: sha256(zipBytes), url: `${origin}/runtime.zip` };
const configPath = path.join(tmp, 'fake-local-model.json');
fs.writeFileSync(
  configPath,
  JSON.stringify({
    hardware: { gpus: [{ name: 'AMD Fake GPU', vendor: 'amd', vramTotalMb: 8192, vramFreeMb: 7000 }], ramTotalMb: 16384, ramFreeMb: 9000, cpuCores: 8, disks: [{ mount: 'C:', kind: 'ssd', freeBytes: 500e9 }] },
    models: [model('fake-a', 'Modelo Falso A', 'fake-a.gguf', '1B', sha256(files['fake-a.gguf'])), model('fake-b', 'Modelo Falso B', 'fake-b.gguf', '2B', sha256(files['fake-b.gguf'])), model('fake-c', 'Modelo Falso C', 'fake-c.gguf', '3B', '0'.repeat(64))],
    runtime: { tag: TAG, assets: { cpu: asset, vulkan: asset, 'cuda-12.4': asset, 'cudart-12.4': asset } },
    serverScript: 'fake-llama-server.mjs',
  }),
);

const pids = new Map();
let launches = 0;
async function launch() {
  const a = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dataDir],
    cwd: repoRoot,
    env: { ...process.env, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_LOCAL_MODEL: 'fake', JARBAS_TEST_LOCAL_MODEL_CONFIG: configPath },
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
const healthOk = async () => {
  try {
    const a = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    const port = a[a.indexOf('--port') + 1];
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return r.status === 200;
  } catch {
    return false;
  }
};
const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
};

let app = await launch();
let exitCode = 0;
try {
  let page = await canvasWindow(app);
  await connected(page);
  log('connected');

  // ---- 1. the section: hardware and cards ----
  await openFromIsland(page, 'Cérebro', 'Cérebro');
  let dialog = page.locator('[role="dialog"]');
  let section = dialog.locator('[data-ui="local-model"]');
  const provider = dialog.getByRole('combobox', { name: 'Provedor' });
  await waitFor(async () => (await provider.inputValue()) === 'claude', 'dialog loaded on Claude');
  await waitFor(async () => (await section.locator('[data-ui="local-card"]').count()) === 3, 'three cards', 30_000);
  check('"Modelo local" starts closed when nothing is running there', !(await section.locator('details').evaluate((d) => d.open)));
  await section.locator('summary').click();
  const hw = await section.locator('[data-ui="local-hardware"]').innerText();
  check('the section shows the hardware (placa, memória de vídeo livre de total, RAM)', hw === 'Placa: AMD Fake GPU · memória de vídeo: 6,8 GB livres de 8,0 GB · memória (RAM): 16,0 GB', hw);
  const tags = await section.locator('[data-ui="local-card"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-tag')));
  check('three cards: rápido / equilibrado / qualidade', tags.join(',') === 'rapido,equilibrado,qualidade', tags.join(','));
  check('a card says where it runs', (await section.locator('[data-id="fake-a"]').innerText()).includes('Roda na placa junto com a voz.'));
  check('nothing was downloaded just by opening the section (no auto-download)', hits.zip === 0 && hits.models.length === 0 && !fs.existsSync(path.join(localDir, 'models')));
  await page.screenshot({ path: path.join(shots, 'local-model-cards.png') });

  // ---- 2. a download whose hash is wrong is refused; no model file is registered ----
  const cardC = section.locator('[data-id="fake-c"]');
  await cardC.getByRole('button', { name: 'Baixar' }).click();
  const confirmText = await cardC.locator('[data-ui="local-confirm"]').innerText();
  check('Baixar asks for one confirmation naming model, source host and size', /Modelo Falso C · huggingface\.co · 0,0 GB/.test(confirmText), confirmText.replace(/\n/g, ' | '));
  check('the confirmation did not start any download', hits.models.length === 0);
  await cardC.getByRole('button', { name: 'Confirmar download' }).click();
  await waitFor(async () => (await section.locator('[data-ui="local-error"]').count()) === 1, 'hash refusal shown', 30_000);
  const err = await section.locator('[data-ui="local-error"]').innerText();
  check('a wrong SHA-256 is refused with a PT-BR message', /SHA-256/.test(err) && /nada foi instalado/.test(err), err);
  check('the refused model is not installed (no file, no partial, still "Baixar")', !fs.existsSync(path.join(localDir, 'models', 'fake-c.gguf')) && walk(localDir).every((f) => !f.endsWith('.part')) && (await cardC.getByRole('button', { name: 'Baixar' }).count()) === 1 && (await cardC.getByRole('button', { name: 'Usar' }).count()) === 0);

  // ---- 3. a good download: progress, then installed ----
  const cardA = section.locator('[data-id="fake-a"]');
  await cardA.getByRole('button', { name: 'Baixar' }).click();
  await cardA.getByRole('button', { name: 'Confirmar download' }).click();
  const sawProgress = await reached(async () => (await cardA.locator('[data-ui="local-progress"] progress').count()) === 1, 'progress shown', 15_000);
  check('the download shows a progress bar and Cancelar', !!sawProgress && (await cardA.getByRole('button', { name: 'Cancelar' }).count()) === 1);
  await waitFor(async () => (await cardA.getByRole('button', { name: 'Usar' }).count()) === 1, 'model installed', 30_000);
  check('the model file is installed with its exact size', fs.existsSync(path.join(localDir, 'models', 'fake-a.gguf')) && fs.statSync(path.join(localDir, 'models', 'fake-a.gguf')).size === files['fake-a.gguf'].length);
  check('the runtime was extracted once (and the zip is not kept)', fs.existsSync(path.join(runtimeFolder, 'fake-llama-server.mjs')) && hits.zip === 1 && !fs.existsSync(path.join(localDir, 'downloads')));
  check('no server was started by the download', readPid() === undefined);

  // ---- 4. Usar: the server starts, the brain switches ----
  await cardA.getByRole('button', { name: 'Usar' }).click();
  const sawStarting = await reached(async () => (await section.locator('[data-ui="local-starting"]').count()) === 1, 'loading line', 8_000);
  check('while loading the section says "carregando o modelo…, pode levar até 2 minutos"', !!sawStarting && (await section.locator('[data-ui="local-starting"]').innerText()) === 'carregando o modelo…, pode levar até 2 minutos');
  await waitFor(async () => (await cardA.locator('[data-ui="local-in-use"]').count()) === 1, 'model in use', 60_000);
  const useHint = dialog.locator('[data-ui="use-brain-hint"]');
  await waitFor(async () => (await useHint.count()) === 1 && (await useHint.innerText()) === 'Este é o cérebro ativo agora.', 'brain active hint', 20_000);
  check('the dialog says "Este é o cérebro ativo agora."', true);
  const pid1 = readPid();
  check('the (fake) server process is running', pid1 !== undefined && alive(pid1), String(pid1));
  const sargs = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  const arg = (n) => sargs[sargs.indexOf(n) + 1];
  check('it listens on 127.0.0.1 only, with the pinned command line', arg('--host') === '127.0.0.1' && arg('-c') === '16384' && arg('-np') === '1' && arg('-ngl') === 'all' && arg('-a') === 'jarbas-local' && sargs.includes('--jinja') && arg('--reasoning') === 'off' && arg('-m') === path.join(localDir, 'models', 'fake-a.gguf'), sargs.join(' '));
  check('"Modo" shows for the local address, on Leve (compact)', (await dialog.getByRole('combobox', { name: 'Modo' }).inputValue()) === 'compact');
  check('the address is local and the model is jarbas-local', (await dialog.getByLabel('Endereço').inputValue()) === `http://127.0.0.1:${arg('--port')}/v1` && (await dialog.getByLabel('Modelo', { exact: true }).inputValue()) === 'jarbas-local');
  await page.screenshot({ path: path.join(shots, 'local-model-active.png') });
  await page.keyboard.press('Escape');

  // ---- 5. a message through the local brain ----
  await say(page, 'olá, modelo local');
  await waitAnswer(page, /resposta do modelo local falso/, 'canned answer');
  check('the panel shows the answer of the local server', true);
  const served = fs.existsSync(requestsFile) ? fs.readFileSync(requestsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  check('the request went to the server with model "jarbas-local"', served.length >= 1 && served.every((r) => r.model === 'jarbas-local'), JSON.stringify(served[0]));
  await page.screenshot({ path: path.join(shots, 'local-model-answer.png') });

  // ---- 6. back to Claude: the server stops ----
  await openFromIsland(page, 'Cérebro', 'Cérebro');
  await provider.selectOption('claude');
  const useClaude = dialog.locator('[data-ui="use-brain"]');
  await waitFor(async () => (await useClaude.count()) === 1 && (await useClaude.isEnabled()), 'Usar este cérebro (Claude)');
  await useClaude.click();
  const stopped = await reached(async () => pid1 !== undefined && !alive(pid1), 'server stopped', 20_000);
  check('switching to Claude stops the server (the process is gone)', !!stopped, String(pid1));
  await waitFor(async () => (await section.locator('[data-id="fake-a"]').getByRole('button', { name: 'Usar' }).count()) === 1, 'Usar offered again', 20_000);
  check('the section offers Usar again (model still installed)', true);

  // ---- 7. Usar again, then quit: the server dies with the app; relaunch: it comes back by itself ----
  await section.locator('[data-id="fake-a"]').getByRole('button', { name: 'Usar' }).click();
  await waitFor(async () => (await section.locator('[data-id="fake-a"]').locator('[data-ui="local-in-use"]').count()) === 1, 'model in use again', 60_000);
  const pid2 = readPid();
  check('a new server process started', pid2 !== undefined && pid2 !== pid1 && alive(pid2), String(pid2));
  await page.keyboard.press('Escape');
  await app.close();
  await waitFor(async () => !fs.existsSync(runtime), 'daemon exit before restart', 15_000);
  const goneWithApp = await reached(async () => pid2 !== undefined && !alive(pid2), 'server stopped with the app', 15_000);
  check('quitting the app stops the server', !!goneWithApp, String(pid2));
  pids.set('llama-1', pid1);
  pids.set('llama-2', pid2);
  app = await launch();
  page = await canvasWindow(app);
  await connected(page);
  const back = await reached(async () => {
    const p = readPid();
    return p !== undefined && p !== pid2 && alive(p) && (await healthOk()) ? p : false;
  }, 'server restarted by itself', 60_000);
  check('relaunch with the local model active: the server comes back by itself (no click)', !!back, `${back} pid-file=${readPid()} was=${pid2} health=${await healthOk()}`);
  if (back) pids.set('llama-3', back);
  // the port is free-picked at each start: the brain's address must have followed it (and the section shows the model in use, with nothing clicked)
  dialog = page.locator('[role="dialog"]');
  section = dialog.locator('[data-ui="local-model"]');
  await openFromIsland(page, 'Cérebro', 'Cérebro');
  const newPort = back ? JSON.parse(fs.readFileSync(argsFile, 'utf8')).at(-1) : '';
  const addressMoved = await reached(async () => (await dialog.getByLabel('Endereço').inputValue()) === `http://127.0.0.1:${newPort}/v1`, 'address follows the new port', 20_000);
  check('the brain address followed the new port', !!addressMoved, addressMoved ? newPort : `${newPort} :: ${(await dialog.innerText().catch((e) => String(e))).slice(0, 700)}`);
  const inUseAgain = await reached(async () => (await section.locator('[data-ui="local-in-use"]').count()) === 1, 'in use after relaunch', 20_000);
  check('the section shows the model in use after the relaunch', !!inUseAgain);
  await page.keyboard.press('Escape');
  // the panel resumes the earlier talk (an old canned answer is already on screen): the proof is a NEW request reaching the new server
  const countServed = () => (fs.existsSync(requestsFile) ? fs.readFileSync(requestsFile, 'utf8').trim().split('\n').length : 0);
  const servedBefore = countServed();
  await say(page, 'e depois do reinício?');
  const answeredAgain = await reached(async () => countServed() > servedBefore, 'a new request reached the restarted server', 30_000);
  check('after the restart the local brain answers (a new request reached the new server)', !!answeredAgain, answeredAgain ? '' : JSON.stringify({ panel: (await jarbasTexts(page)).slice(-3), body: (await page.evaluate(() => document.body.innerText)).slice(-600), port: arg('--port'), args: fs.readFileSync(argsFile, 'utf8') }));
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
  check('daemon exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  const left = [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`);
  check('no tracked process left (electron, jarbasd and the fake server, both runs)', !!dead, left.join(',') || [...pids].map(([l, p]) => `${l}:${p}`).join(' '));
  for (const [, p] of pids) forceKill(p);
  const lastPid = readPid();
  if (lastPid !== undefined) forceKill(lastPid);
  await new Promise((r) => fixture.close(() => r()));
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''} in ${Math.round((Date.now() - t0) / 1000)} s; screenshots in ${shots}`);
assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
