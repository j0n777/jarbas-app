// End-to-end check of the canvas zoom, the Navegador's page zoom and Menu → Capacidades → "Mapa ao vivo".
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/map-check.mjs [screenshotDir]
//
// The real app on a temporary --data-dir. The map itself is the public site endtimes.live: with no network the check of
// its content is skipped (reported), everything else runs on a page served here.
// Needs a display; not part of `pnpm test`.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { canvasWindow } from './canvas-window.mjs';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-map-shots'));
fs.mkdirSync(shots, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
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

const PAGE = `<!doctype html><title>alvo</title><body style="margin:0"><button id="b" style="position:absolute;left:300px;top:200px;width:40px;height:20px" onclick="document.title='clicado'">alvo</button>`;
const server = http.createServer((_q, r) => r.setHeader('content-type', 'text/html').end(PAGE));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const local = `http://127.0.0.1:${server.address().port}/`;

let exitCode = 0;
const app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir], cwd: path.resolve(appDir, '../..'), env: { ...process.env, JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HUD: 'single' } });
/** Runs in main on the pane's guest page. */
const guest = (fn, arg) => app.evaluate(async ({ webContents }, [src, a]) => {
  const g = webContents.getAllWebContents().find((c) => c.getType() === 'webview');
  return g ? await new Function('g', 'a', `return (${src})(g, a)`)(g, a) : undefined;
}, [fn.toString(), arg]);
try {
  const page = await canvasWindow(app);
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  const scale = () => page.evaluate(() => Number(/scale\(([\d.]+)\)/.exec(document.querySelector('.jc-world').style.transform)[1]));

  // ---- the canvas zoom ----
  const zoom = page.locator('.jc-zoom');
  await zoom.getByRole('button', { name: 'Aumentar o zoom' }).click();
  check('+ zooms the canvas in', (await scale()) === 1.1, String(await scale()));
  await page.keyboard.press('Control+-');
  await page.keyboard.press('Control+-');
  check('Ctrl − zooms it out', (await scale()) === 0.9, String(await scale()));
  check('the page itself is not zoomed (only the canvas)', (await app.evaluate(({ BrowserWindow }) => Math.max(...BrowserWindow.getAllWindows().map((w) => w.webContents.getZoomFactor())))) === 1);
  await page.keyboard.press('Control+0');
  check('Ctrl 0 goes back to 100 %', (await scale()) === 1 && (await zoom.innerText()).includes('100%'));
  const boxes = await page.evaluate(() => [...document.querySelectorAll('.jc-zoom, .jc-mode, .jc-arrange, .jd-dock')].map((e) => ({ c: e.className, ...e.getBoundingClientRect().toJSON() })));
  const z = boxes.find((b) => b.c === 'jc-zoom');
  check('the zoom buttons cover nothing', boxes.every((b) => b === z || b.right <= z.left || b.left >= z.right || b.bottom <= z.top || b.top >= z.bottom), JSON.stringify(boxes.map((b) => [b.c, Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)])));

  // ---- the live map ----
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Mapa ao vivo' }).click();
  const url = () => guest((g) => g.getURL());
  await waitFor(url, 'the Navegador pane');
  const online = await waitFor(async () => (await guest((g) => g.executeJavaScript("!!document.querySelector('.leaflet-container, canvas')").catch(() => false))) === true, 'the map', 40_000).catch(() => false);
  if (online) {
    check('"Mapa ao vivo" shows the map of endtimes.live', (await url()).startsWith('https://endtimes.live/'), await url());
    await sleep(6000);
    await page.screenshot({ path: path.join(shots, 'map-live.png') });
  } else log('SKIP the content of endtimes.live (no answer from the site)');

  // ---- the page zoom, and the brain's clicks on a zoomed page ----
  const address = page.getByLabel('Endereço');
  await address.fill(local);
  await address.press('Enter');
  await waitFor(async () => (await guest((g) => g.getTitle())) === 'alvo', 'the local page');
  const bigger = page.getByRole('button', { name: 'Aumentar a página' });
  for (let i = 0; i < 3; i++) await bigger.click();
  check('the pane zooms its page', (await guest((g) => g.getZoomFactor())) === 1.5, String(await guest((g) => g.getZoomFactor())));
  await page.screenshot({ path: path.join(shots, 'map-page-zoom.png') });
  // the same calls BrowserController makes: the element's CSS box, then a CDP mouse event there
  await guest(async (g) => {
    if (!g.debugger.isAttached()) g.debugger.attach('1.3');
    const e = await g.debugger.sendCommand('Runtime.evaluate', { returnByValue: true, expression: "(()=>{const r=document.getElementById('b').getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()" });
    const { x, y } = e.result.value;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await g.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
  });
  check("the brain's click lands on its target on a zoomed page", await waitFor(async () => (await guest((g) => g.getTitle())) === 'clicado', 'the click', 3000).catch(() => false));

  // ---- back to the map from another page ----
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Mapa ao vivo' }).click();
  if (online) check('with the pane open on another page, the item goes to the map', await waitFor(async () => (await url()).startsWith('https://endtimes.live/'), 'the map again').catch(() => false));
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  await (await canvasWindow(app)).screenshot({ path: path.join(shots, 'map-error.png') }).catch(() => {});
} finally {
  await app.close().catch(() => {});
  server.close();
}
const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
await sleep(1000);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
