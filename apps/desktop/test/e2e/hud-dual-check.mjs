// Proof of the HUD on TWO REAL displays (Modo Jarvis). Needs a machine with 2+ monitors; exits 0 with "skipped" on one.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/hud-dual-check.mjs [screenshotDir]
//
// Starts the real app on a temporary --data-dir with the scripted brain and WITHOUT JARBAS_TEST_HUD, so the HUD plans on
// the real displays: it must open by itself, frameless, filling the display that does not hold the canvas, draw the WebGL
// core, follow the canvas when it moves to the other display, land on a display picked by id, and go away when turned off.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedEffects3d, seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-hud-dual-shots'));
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

const env = { ...process.env, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake' };
delete env.JARBAS_TEST_HUD;
const app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir, '--mute-audio'], cwd: repoRoot, env });
const hudPage = () => app.windows().find((w) => w.url().includes('hud.html'));
/** Where the canvas and the HUD windows are, and the real displays. */
const layout = () =>
  app.evaluate(({ BrowserWindow, screen }) => {
    const all = BrowserWindow.getAllWindows();
    const find = (name) => all.find((x) => x.webContents.getURL().includes(name));
    const hud = find('hud.html');
    const canvas = all.find((x) => /canvas|index\.html/.test(x.webContents.getURL()) && !x.webContents.getURL().includes('hud.html') && x.isVisible() && x.getBounds().width > 600);
    const disp = (w) => (w ? screen.getDisplayMatching(w.getBounds()).id : undefined);
    return {
      displays: screen.getAllDisplays().map((d) => ({ id: d.id, bounds: d.bounds })),
      hud: hud ? { bounds: hud.getBounds(), display: disp(hud), visible: hud.isVisible(), focused: hud.isFocused() } : undefined,
      canvas: canvas ? { bounds: canvas.getBounds(), display: disp(canvas), url: canvas.webContents.getURL().split('/').pop() } : undefined,
    };
  });
const fills = (l) => {
  const d = l.displays.find((x) => x.id === l.hud?.display);
  return !!d && l.hud.bounds.x === d.bounds.x && l.hud.bounds.y === d.bounds.y && l.hud.bounds.width === d.bounds.width && l.hud.bounds.height === d.bounds.height;
};

let exitCode = 0;
let skipped = false;
try {
  const page = await app.firstWindow();
  const first = await layout();
  if (first.displays.length < 2) {
    skipped = true;
    log('skipped: this machine has one display');
  } else {
    const canvasPage = await waitFor(() => app.windows().find((w) => !w.url().includes('hud.html') && w.url().includes('canvas')) ?? app.windows().find((w) => !w.url().includes('hud.html')), 'the canvas page');
    await canvasPage.waitForSelector('.jc-canvas', { timeout: 60_000 });
    void page;

    // ---- it opens by itself on the display without the canvas ----
    const hud = await waitFor(() => hudPage(), 'the HUD window to open by itself (2 displays: on by default)', 30_000);
    await hud.waitForSelector('.hud');
    const l1 = await waitFor(async () => {
      const l = await layout();
      return l.hud && l.canvas ? l : undefined;
    }, 'both windows');
    log('displays', JSON.stringify(l1.displays));
    log('canvas', JSON.stringify(l1.canvas), 'hud', JSON.stringify(l1.hud));
    check('two displays: the HUD opens without being asked', true);
    check('it is on a display that does not hold the canvas', l1.hud.display !== l1.canvas.display, `hud ${l1.hud.display} canvas ${l1.canvas.display}`);
    check('it fills that display exactly', fills(l1), JSON.stringify(l1.hud.bounds));
    check('opening it did not take the focus from the canvas', l1.hud.focused === false);
    const frame = await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('hud.html'));
      const b = w.getBounds();
      const c = w.getContentBounds();
      return { frameless: b.width === c.width && b.height === c.height, onTop: w.isAlwaysOnTop() };
    });
    check('it has no window frame', frame.frameless, JSON.stringify(frame));

    // ---- the WebGL core really draws there ----
    const core = hud.locator('canvas.jo-core3d');
    await waitFor(async () => (await core.count()) === 1, 'the Core3D canvas', 20_000);
    await waitFor(async () => (await hud.locator('.hud').getAttribute('data-booting')) === null, 'the opening to end', 8_000).catch(() => {});
    const gl = await core.evaluate((c) => ({ w: c.width, h: c.height, ctx: !!(c.getContext('webgl2') || c.getContext('webgl')) }));
    check('the core is a real WebGL canvas on that display', gl.ctx && gl.w > 0 && gl.h > 0, JSON.stringify(gl));
    await hud.screenshot({ path: path.join(shots, 'hud-dual-1.png') });
    const size = await hud.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    const d1 = l1.displays.find((x) => x.id === l1.hud.display);
    check('the page is as large as the display', size.w === d1.bounds.width && size.h === d1.bounds.height, JSON.stringify(size));

    // ---- the canvas moves to the HUD's display: the HUD goes to the other one ----
    await app.evaluate(({ BrowserWindow }, target) => {
      const w = BrowserWindow.getAllWindows().find((x) => !x.webContents.getURL().includes('hud.html') && x.isVisible() && x.getBounds().width > 600);
      if (w.isMaximized()) w.unmaximize();
      w.setBounds({ x: target.x + 60, y: target.y + 60, width: Math.min(1100, target.width - 120), height: Math.min(700, target.height - 120) });
      // Windows emits 'moved' only at the end of a user drag (WM_EXITSIZEMOVE); a programmatic move needs it said
      w.emit('moved');
    }, d1.bounds);
    const l2 = await waitFor(async () => {
      const l = await layout();
      return l.hud && l.canvas && l.canvas.display === d1.id && l.hud.display !== d1.id ? l : undefined;
    }, 'the HUD to swap displays', 15_000).catch(async () => layout());
    check('canvas moved onto the HUD display: the HUD swaps to the other display', !!l2.hud && l2.hud.display !== l2.canvas?.display, `hud ${l2.hud?.display} canvas ${l2.canvas?.display}`);
    check('it fills the new display exactly', !!l2.hud && fills(l2), JSON.stringify(l2.hud?.bounds));
    const hudB = await waitFor(() => hudPage(), 'the HUD page after the swap');
    await hudB.waitForSelector('.hud');
    await sleep(1500);
    await hudB.screenshot({ path: path.join(shots, 'hud-dual-2.png') });

    // ---- a display picked by id wins over "auto" (even the canvas's own) ----
    await canvasPage.evaluate((id) => window.jarbas.send({ type: 'hud_set', display: id }), l2.canvas.display);
    const l3 = await waitFor(async () => {
      const l = await layout();
      return l.hud && l.hud.display === l2.canvas.display ? l : undefined;
    }, 'the HUD on the picked display', 15_000).catch(async () => layout());
    check('a display picked by id is respected', l3.hud?.display === l2.canvas.display, `hud ${l3.hud?.display}`);
    const saved = path.join(dataDir, 'desktop', 'hud.json');
    await waitFor(() => fs.existsSync(saved), 'hud.json', 5_000).catch(() => {});
    check('the choice is saved in the temp profile (hud.json)', fs.existsSync(saved), fs.existsSync(saved) ? fs.readFileSync(saved, 'utf8') : '');

    // ---- off: the window goes away and stays away; on again: it returns ----
    await canvasPage.evaluate(() => window.jarbas.send({ type: 'hud_set', enabled: false }));
    const off = await waitFor(() => hudPage() === undefined, 'the HUD to close', 10_000).catch(() => false);
    check('turned off: the window closes', !!off);
    await canvasPage.evaluate(() => window.jarbas.send({ type: 'hud_set', enabled: true, display: 'auto' }));
    const back = await waitFor(() => hudPage(), 'the HUD back', 15_000).catch(() => undefined);
    check('turned on again: it returns', !!back);
    const l4 = await layout();
    check('back on "auto": away from the canvas again', !!l4.hud && l4.hud.display !== l4.canvas?.display, `hud ${l4.hud?.display} canvas ${l4.canvas?.display}`);
  }
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  const runtime = path.join(dataDir, 'run', 'daemon.json');
  const gone = await waitFor(async () => !fs.existsSync(runtime), 'daemon exit', 15_000).catch(() => false);
  if (!skipped) check('daemon exited with the app', !!gone);
}

const failed = results.filter((r) => !r.ok);
log(skipped ? 'skipped (one display)' : `${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
if (!skipped) assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
