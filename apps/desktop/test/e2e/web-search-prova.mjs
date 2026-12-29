// End-to-end proof that the REAL Claude brain answers a current-information question (the weather) by itself, with its
// read-only web search: no browser opened, no confirmation card, no "look at the screen".
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/web-search-prova.mjs
//
// The real app on a temporary --data-dir (never the real profile), `--mute-audio`, JARBAS_TEST_VOICE=fake. NO
// JARBAS_TEST_BRAIN: the installed, logged-in `claude` CLI answers (it spends a little of the user's subscription).
// Only Playwright into the app's own windows. Not part of `pnpm test` nor of `e2e:all`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-web-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
seedEffects3d(dataDir, 'desligado');
const runtime = path.join(dataDir, 'run', 'daemon.json');

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  log(ok ? 'PASS' : 'FAIL', name, detail);
};
async function waitFor(fn, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(200);
  }
}
const audit = () => {
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
  try {
    return db.prepare('SELECT action, detail FROM audit ORDER BY id').all();
  } finally {
    db.close();
  }
};

const env = { ...process.env, JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HUD: 'single' };
delete env.JARBAS_TEST_BRAIN; // the real Claude brain
const app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir, '--mute-audio'], cwd: repoRoot, env });
const pids = [app.process().pid];
let exitCode = 0;
try {
  const page = await canvasWindow(app);
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  try {
    pids.push(JSON.parse(fs.readFileSync(runtime, 'utf8')).pid);
  } catch {
    /* best effort */
  }
  const panel = page.locator('.jd-panel');
  if ((await panel.count()) !== 1) {
    await page.keyboard.press('Control+j');
    await waitFor(async () => (await panel.count()) === 1, 'conversation panel');
  }
  const ASK = 'Vai chover hoje em Porto Alegre?';
  const t0 = Date.now();
  const input = page.locator('.jd-input');
  await input.fill(ASK);
  await input.press('Enter');
  const replies = () =>
    panel.locator('.jd-msg').evaluateAll((els) => {
      const items = els.map((e) => ({ me: e.classList.contains('me'), text: e.innerText }));
      const i = items.map((m) => m.me).lastIndexOf(true);
      return i < 0 ? [] : items.slice(i + 1).filter((m) => !m.me).map((m) => m.text);
    });
  let last = '';
  let since = Date.now();
  for (;;) {
    const cur = (await replies()).join('\n');
    if (cur !== last) {
      last = cur;
      since = Date.now();
    }
    if (cur && Date.now() - since > 8000) break;
    if (Date.now() - t0 > 150_000) throw new Error(`timeout waiting for the answer (last: ${last})`);
    await sleep(500);
  }
  log('USER   >', ASK);
  log('JARBAS >', last.replace(/\s+/g, ' ').slice(0, 600));
  log('answer after', Math.round((since - t0) / 1000), 's');
  const rows = audit();
  const actions = rows.map((r) => r.action);
  check('the brain answered with weather content (rain, chance, degrees or a forecast word)', /chuv|chov|pancada|temporal|tempestade|garoa|sol|nublado|°|%|mm/i.test(last), '');
  check('it did not send the user to the screen or the browser', !/navegador|olhad|na tela|não consigo (ler|ver)/i.test(last));
  check('no confirmation card was requested', !actions.includes('brain_confirm_requested'), actions.filter((a) => a.startsWith('brain_confirm')).join(','));
  check('no link or program was opened', !rows.some((r) => r.action === 'brain_pc'), JSON.stringify(rows.filter((r) => r.action === 'brain_pc')));
  check('the answer carries no link list', !/Sources:|https?:\/\//i.test(last));
  check('no card is on screen', (await page.locator('[data-ui="confirm-card"], .jd-confirm').count()) === 0);
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  await waitFor(async () => !fs.existsSync(runtime), 'daemon exit', 15_000).catch(() => {});
  if (process.platform === 'win32') for (const p of pids) spawnSync('taskkill', ['/PID', String(p), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}
const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}`);
assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
