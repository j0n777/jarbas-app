// End-to-end check of the HUD (painel de comando, Modo Jarvis phase 2/3).
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/hud-check.mjs [screenshotDir]
//
// Starts the real app on a temporary --data-dir (never the real profile) with `--mute-audio`, "Efeitos 3D" `ligado`, the
// scripted test brain and JARBAS_TEST_HUD=single (the HUD plans as if the primary display were the only one, whatever the
// monitors: the overlay case, reproducible on any machine). Opens the HUD like the dialog's button does (hud_toggle, through
// main), then proves on the real window: the WebGL core draws a non-blank canvas, a real shell session shows as a panel with
// its state, the CPU/memory stats arrive from main, the effects switch to the static ring with "Desligado", a click on the
// panel gives the session back to the canvas and closes the overlay, and Esc closes it. Needs a display and a GPU/software
// GL; not part of `pnpm test`. The display-per-monitor placement (2+ displays) is covered by unit tests; it needs a second
// monitor to look at.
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
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-hud-shots'));
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
seedEffects3d(dataDir, 'ligado');
const projectDir = path.join(tmp, 'proj');
fs.mkdirSync(projectDir, { recursive: true });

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
  env: { ...process.env, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_HUD: 'single' },
});
const hudPage = () => app.windows().find((w) => w.url().includes('hud.html'));

/** Lit pixels of a PNG (decoded in the page, no network): how many, and how many lean cyan. */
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
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) {
      const [r, gr, b] = [d[i], d[i + 1], d[i + 2]];
      sum += r + gr + b;
      if (Math.max(r, gr, b) > 90) lit++;
      if (b > 120 && gr > 100 && r < b - 30) cyan++;
    }
    return { lit, cyan, sum, total: d.length / 4 };
  }, png.toString('base64'));
}

let exitCode = 0;
try {
  const page = await canvasWindow(app);
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: Number(process.env.JARBAS_E2E_CONNECT_MS ?? 60_000) });
  log('connected');

  // a real shell session (register_project only for a folder the native picker returned: stub the picker in main)
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, projectDir);
  const spawned = await page.evaluate(async ({ root }) => {
    let n = 0;
    const request = (req) =>
      new Promise((resolve) => {
        const id = `e2e:${++n}`;
        const off = window.jarbas.on((m) => {
          if (m.type === 'response' && m.id === id) {
            off();
            resolve(m);
          }
        });
        window.jarbas.send({ type: 'request', id, req });
      });
    await new Promise((resolve) => {
      const off = window.jarbas.on((m) => {
        if (m.type === 'response' && m.id === 'e2e:pick') {
          off();
          resolve(m);
        }
      });
      window.jarbas.send({ type: 'pick-folder', id: 'e2e:pick' });
    });
    await request({ type: 'register_project', root, name: 'e2e' });
    return request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: root, title: 'front build' } });
  }, { root: projectDir });
  const id = spawned.result.id;
  await waitFor(async () => (await page.locator('.jw-badge', { hasText: 'rodando' }).count()) === 1, 'session running', 30_000);

  // ---- one display: hidden by default, opened like the dialog's button does ----
  check('single display: no HUD window by default', hudPage() === undefined);
  await page.evaluate(() => window.jarbas.send({ type: 'hud_toggle' }));
  const hud = await waitFor(() => hudPage(), 'the HUD window', 20_000);
  await hud.waitForSelector('.hud');
  check('the HUD opens (overlay) on hud_toggle', true);
  const bounds = await app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('hud.html'));
    return { win: w.getBounds(), display: screen.getPrimaryDisplay().bounds, onTop: w.isAlwaysOnTop() };
  });
  check('it fills the display', bounds.win.width === bounds.display.width && bounds.win.height === bounds.display.height, JSON.stringify(bounds));

  // ---- the core: WebGL, not blank, cyan ----
  const canvas = hud.locator('canvas.jo-core3d');
  await waitFor(async () => (await canvas.count()) === 1, 'the Core3D canvas', 20_000);
  await waitFor(async () => (await hud.locator('.hud-core').getAttribute('data-core3d')) !== null, 'first frame', 20_000).catch(() => {});
  // let the opening (<= 2.5 s) finish, then look
  await waitFor(async () => (await hud.locator('.hud').getAttribute('data-booting')) === null, 'the opening to end', 8_000).catch(() => {});
  // the e2e's voice is off, so the resting core is the dim "voz desligada" one: put it to work like the brain would (a push to this window)
  const pushToHud = (msg) =>
    app.evaluate(({ BrowserWindow }, m) => {
      BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('hud.html'))?.webContents.send('jarbas:m2r', { type: 'push', msg: m });
    }, msg);
  await pushToHud({ type: 'brain_status', status: 'thinking' });
  await waitFor(async () => (await hud.locator('.hud-core').getAttribute('data-state')) === 'thinking', 'thinking state', 10_000);
  await sleep(800);
  const shotCore = async (name) => litPixels(hud, await canvas.screenshot({ path: path.join(shots, name) }));
  const a = await shotCore('hud-core-a.png');
  check('the HUD core is not blank (lit pixels)', a.lit > 300, JSON.stringify(a));
  check('thinking is cyan', a.cyan > 100, JSON.stringify(a));
  await sleep(400);
  const b = await shotCore('hud-core-b.png');
  check('it moves between two frames', a.sum !== b.sum, `${a.sum} vs ${b.sum}`);
  const gl = await canvas.evaluate((c) => ({ w: c.width, h: c.height, ctx: !!(c.getContext('webgl2') || c.getContext('webgl')) }));
  check('it is a real WebGL canvas', gl.ctx && gl.w > 0 && gl.h > 0, JSON.stringify(gl));

  // ---- the panels ----
  const panel = hud.locator(`[data-session="${id}"]`);
  await waitFor(async () => (await panel.count()) === 1, 'the session panel', 20_000);
  check('the session shows as a panel: name, project and preset', /front build/.test(await panel.innerText()) && /e2e/.test(await panel.innerText()) && /shell/.test(await panel.innerText()), (await panel.innerText()).replace(/\n/g, ' | '));
  check('state: rodando', (await panel.getAttribute('data-state')) === 'rodando');
  await waitFor(async () => /\d+%/.test(await hud.locator('.hud-stats').innerText()), 'the CPU stat from main', 10_000).catch(() => {});
  check('CPU and memory arrive from main', /\d+%/.test(await hud.locator('.hud-stats').innerText()) && /GB/.test(await hud.locator('.hud-stats').innerText()), (await hud.locator('.hud-stats').innerText()).replace(/\n/g, ' '));
  check('clock shown', /^\d\d:\d\d$/.test((await hud.locator('.hud-time').innerText()).trim()));
  await hud.screenshot({ path: path.join(shots, 'hud-full.png') });
  check('screenshot saved', fs.existsSync(path.join(shots, 'hud-full.png')), shots);

  // ---- security: the HUD page has no way to change anything but the focus ----
  const refused = await hud.evaluate(
    () =>
      new Promise((resolve) => {
        const off = window.jarbas.on((m) => {
          if (m.type === 'response' && m.id === 'e2e:refuse') {
            off();
            resolve(m);
          }
        });
        window.jarbas.send({ type: 'request', id: 'e2e:refuse', req: { type: 'get_autonomy' } });
        setTimeout(() => resolve(undefined), 4000);
      }),
  );
  check('a request outside the HUD allowlist gets no answer', refused === undefined || refused.ok === false, JSON.stringify(refused));

  // ---- Desligado: the static ring, no WebGL, the panels stay ----
  await page.evaluate(() => window.jarbas.send({ type: 'effects3d_set', mode: 'desligado' }));
  const ring = await waitFor(async () => (await hud.locator('canvas.jo-core3d').count()) === 0 && (await hud.locator('svg.hud-ring').count()) === 1, 'the static ring', 15_000).catch(() => false);
  check('Efeitos 3D desligado: a static ring instead of WebGL', !!ring);
  check('the panels stay with the effects off', (await panel.count()) === 1);
  await hud.screenshot({ path: path.join(shots, 'hud-desligado.png') });
  await page.evaluate(() => window.jarbas.send({ type: 'effects3d_set', mode: 'ligado' }));
  await waitFor(async () => (await hud.locator('canvas.jo-core3d').count()) === 1, 'Core3D again', 15_000);

  // ---- a click on the panel gives the session to the canvas and gets the overlay out of the way ----
  await panel.click();
  const gone = await waitFor(() => hudPage() === undefined, 'the overlay to close after the click', 10_000).catch(() => false);
  check('click on a session panel: the overlay closes and the canvas shows the session', !!gone);

  // ---- Esc closes the overlay ----
  await page.evaluate(() => window.jarbas.send({ type: 'hud_toggle' }));
  const hud2 = await waitFor(() => hudPage(), 'the HUD again', 20_000);
  await hud2.waitForSelector('.hud');
  await hud2.keyboard.press('Escape').catch(() => {}); // the window closes under the key press
  const closed = await waitFor(() => hudPage() === undefined, 'Esc to close the overlay', 10_000).catch(() => false);
  check('Esc closes the overlay', !!closed);
  const saved = fs.existsSync(path.join(dataDir, 'desktop', 'hud.json'));
  check('the overlay is never saved (a single display writes no hud.json)', !saved);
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
