// End-to-end check of the 3D reactor core on the orb ("Efeitos 3D", Modo Jarvis phase 1).
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/core3d-check.mjs [screenshotDir]
//
// Starts the real app on a temporary --data-dir (never the real profile) with `--mute-audio`, "Efeitos 3D" `ligado`
// and the scripted test brain. The orb's states are injected from the MAIN process (`webContents.send` on the real
// main → renderer channel, like dock-check.mjs). Proves with the real GPU path that the orb draws a non-blank WebGL
// canvas: the canvas region of a page screenshot is decoded in the page and its lit pixels counted; it is cyan while
// thinking, red on an error, it moves between two frames, and "Desligado" (the real `effects3d_set` through main)
// gives the CSS reactor back. Needs a display and a GPU/software GL; not part of `pnpm test`.
import assert from 'node:assert/strict';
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
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-core3d-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
seedEffects3d(dataDir, 'ligado');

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

const app = await electron.launch({
  executablePath: electronPath,
  args: [appDir, '--data-dir', dataDir, '--mute-audio'],
  cwd: repoRoot,
  env: { ...process.env, JARBAS_TEST_BRAIN: 'scripted' },
});
const pushToRenderer = (msg) =>
  app.evaluate(({ BrowserWindow }, m) => {
    BrowserWindow.getAllWindows()[0].webContents.send('jarbas:m2r', { type: 'push', msg: m });
  }, msg);

/** Lit pixels of a PNG (decoded in the page, no network): how many, and how many lean cyan / red. */
async function litPixels(page, png) {
  return page.evaluate(async (b64) => {
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const cv = document.createElement('canvas');
    cv.width = bmp.width;
    cv.height = bmp.height;
    const g = cv.getContext('2d');
    g.drawImage(bmp, 0, 0);
    const d = g.getImageData(0, 0, cv.width, cv.height).data;
    let lit = 0;
    let cyan = 0;
    let red = 0;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) {
      const [r, gr, b] = [d[i], d[i + 1], d[i + 2]];
      sum += r + gr + b;
      if (Math.max(r, gr, b) > 90) lit++;
      if (b > 120 && gr > 100 && r < b - 30) cyan++;
      if (r > 120 && r > b + 40 && r > gr + 40) red++;
    }
    return { lit, cyan, red, sum, total: d.length / 4 };
  }, png.toString('base64'));
}

let exitCode = 0;
try {
  const page = await canvasWindow(app);
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: Number(process.env.JARBAS_E2E_CONNECT_MS ?? 60_000) });
  log('connected');

  const canvas = page.locator('canvas.jo-core3d');
  const stage = page.locator('.jo-stage');
  const shot = async (name) => {
    const png = await canvas.screenshot({ path: path.join(shots, name) });
    return litPixels(page, png);
  };

  // ---- thinking: the dock goes to the centre stage with the orb ----
  await pushToRenderer({ type: 'brain_status', status: 'thinking' });
  await waitFor(async () => (await canvas.count()) === 1, 'the Core3D canvas', 20_000);
  const ready = await waitFor(async () => (await stage.getAttribute('data-core3d')) !== null, 'first frame (data-core3d)', 20_000).catch(() => false);
  check('Efeitos 3D ligado: the WebGL core replaces the CSS reactor once it draws', !!ready && (await page.locator('.jo-stage .jd-reactor-stage').count()) === 0);
  await sleep(600);
  const a = await shot('core3d-thinking-a.png');
  check('the canvas is not blank (lit pixels)', a.lit > 300, JSON.stringify(a));
  check('thinking is cyan', a.cyan > 100 && a.cyan > a.red * 3, JSON.stringify(a));
  await sleep(400);
  const b = await shot('core3d-thinking-b.png');
  check('it moves between two frames (the rings turn)', a.sum !== b.sum, `${a.sum} vs ${b.sum}`);
  const gl = await canvas.evaluate((c) => ({ w: c.width, h: c.height, ctx: !!(c.getContext('webgl2') || c.getContext('webgl')) }));
  check('it is a real WebGL canvas, with a backing store', gl.ctx && gl.w > 0 && gl.h > 0, JSON.stringify(gl));
  await page.screenshot({ path: path.join(shots, 'core3d-page-thinking.png') });

  // ---- error: red ----
  await pushToRenderer({ type: 'brain_status', status: 'error', detail: 'falha de teste' });
  await waitFor(async () => (await stage.getAttribute('data-state')) === 'error', 'error state', 10_000);
  await sleep(700);
  const e = await shot('core3d-error.png');
  check('error is red', e.red > 100 && e.red > e.cyan * 3, JSON.stringify(e));

  // ---- Desligado (through main, like the dialog): the CSS reactor again, no canvas ----
  await pushToRenderer({ type: 'brain_status', status: 'thinking' });
  await waitFor(async () => (await stage.getAttribute('data-state')) === 'thinking', 'thinking again', 10_000);
  await page.evaluate(() => window.jarbas.send({ type: 'effects3d_set', mode: 'desligado' }));
  const css = await waitFor(async () => (await canvas.count()) === 0 && (await page.locator('.jo-stage .jd-reactor-stage').count()) === 1, 'CSS orb after desligado', 15_000).catch(() => false);
  check('Desligado: no canvas, the CSS reactor is back', !!css);
  await page.screenshot({ path: path.join(shots, 'core3d-page-desligado.png') });
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'desktop', 'appearance.json'), 'utf8'));
  check('the choice is saved in appearance.json', saved.effects3d === 'desligado', JSON.stringify(saved));
  await page.evaluate(() => window.jarbas.send({ type: 'effects3d_set', mode: 'ligado' }));
  await waitFor(async () => (await canvas.count()) === 1, 'Core3D again', 15_000);
  check('Ligado again brings the core back', true);
  await pushToRenderer({ type: 'brain_status', status: 'idle' });
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  const runtime = path.join(dataDir, 'run', 'daemon.json');
  const gone = await waitFor(async () => !fs.existsSync(runtime), 'daemon exit', 15_000).catch(() => false);
  check('daemon exited with the app', !!gone);
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
