// End-to-end check of the dock (Plan 3A Task 7): reactor, caption, conversation panel and composer.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/dock-check.mjs [screenshotDir]
//
// Starts the real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir, with the scripted test
// brain (JARBAS_TEST_BRAIN=scripted; deterministic, no cost) unless JARBAS_E2E_REAL_BRAIN=1 — then it sends ONE tiny
// real message to the brain ("diga oi em uma palavra") when `claude` is available and logged in. If the brain does not
// answer in time (or reports an error), the answer is injected from the MAIN process with `webContents.send` on the
// real main→renderer channel (preload zod validation + store sanitization still apply). Error, brain_tool and
// malicious-text cases are always injected that way. Needs a display; not part of `pnpm test`.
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
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-dock-shots'));
fs.mkdirSync(shots, { recursive: true });
const skipBrain = process.env.JARBAS_E2E_NO_BRAIN === '1';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
// this suite looks at the CSS orb (jd-reactor): "Efeitos 3D" off; core3d-check.mjs covers the WebGL core
seedEffects3d(dataDir, 'desligado');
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
  args: [appDir, '--data-dir', dataDir],
  cwd: repoRoot,
  env: { ...process.env, ...(process.env.JARBAS_E2E_REAL_BRAIN === '1' ? {} : { JARBAS_TEST_BRAIN: 'scripted' }) },
});
const pushToRenderer = (msg) =>
  app.evaluate(({ BrowserWindow }, m) => {
    BrowserWindow.getAllWindows()[0].webContents.send('jarbas:m2r', { type: 'push', msg: m });
  }, msg);

let exitCode = 0;
try {
  const page = await app.firstWindow();
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  log('connected');

  // register_project is only forwarded for a folder the native picker returned (Task 8): stub the picker in main.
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
    return [await request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: root, title: 'front build' } })];
  }, { root: projectDir });
  const id = spawned[0].result.id;
  const win = page.locator(`[data-window="${id}"]`);
  await waitFor(async () => (await win.count()) === 1, 'window');
  await waitFor(async () => (await page.locator('.jw-badge', { hasText: 'rodando' }).count()) === 1, 'running', 30_000);
  await sleep(1000);

  const dock = page.locator('[data-ui="dock"]');
  const panel = page.locator('.jd-panel');
  const reactor = dock.locator('.jd-reactor');
  const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));

  // ---- collapsed: discreet, bottom centre, does not cover the window ----
  {
    const b = await dock.boundingBox();
    check('dock at the bottom centre', Math.abs(b.x + b.width / 2 - vp.w / 2) < 4 && vp.h - (b.y + b.height) < 24, JSON.stringify(b));
    check('dock is one discreet line (< 64 px tall)', b.height < 64, String(b.height));
    const w = await win.boundingBox();
    check('session window ends above the dock', w.y + w.height <= b.y + 1, JSON.stringify({ win: w, dock: b }));
    check('collapsed by default', (await panel.count()) === 0);
    check('reactor idle', (await reactor.getAttribute('data-state')) === 'idle');
    check('placeholder caption', (await dock.innerText()).includes('Ctrl+J'));
  }
  await page.screenshot({ path: path.join(shots, '12-dock-collapsed.png') });

  // ---- Ctrl+J from inside a terminal opens the panel and focuses the composer ----
  await win.locator('.xterm').click();
  await sleep(200);
  await page.keyboard.press('Control+j');
  await waitFor(async () => (await panel.count()) === 1, 'panel open');
  check('Ctrl+J inside a terminal opens the conversation', true);
  check('composer focused', await page.evaluate(() => document.activeElement?.classList.contains('jd-input')));
  await page.keyboard.press('Escape');
  await waitFor(async () => (await panel.count()) === 0, 'panel closed by Esc');
  check('Esc collapses', true);
  await dock.locator('.jd-toggle').click();
  await waitFor(async () => (await panel.count()) === 1, 'panel open by click');
  check('click on the dock expands', true);

  // ---- one real message to the brain ----
  const input = page.locator('.jd-input');
  await input.fill('diga oi em uma palavra');
  await input.press('Enter');
  let real = false;
  if (!skipBrain) {
    try {
      await waitFor(async () => (await page.locator('.jd-state', { hasText: 'Enviado' }).count()) > 0 || (await page.locator('.jd-error').count()) > 0, 'sent', 30_000);
      check('composer shows "Enviado"', (await page.locator('.jd-state', { hasText: 'Enviado' }).count()) > 0, await page.locator('.jd-composer').innerText());
      check('user line in the panel', (await panel.locator('.jd-msg.me').allInnerTexts()).join('|') === 'diga oi em uma palavra');
      const sawThinking = await waitFor(async () => (await reactor.getAttribute('data-state')) === 'thinking', 'thinking', 30_000).catch(() => false);
      check('reactor thinking while the brain works', !!sawThinking);
      if (sawThinking) {
        const spin = await reactor.locator('.jd-r-spin').evaluate((el) => getComputedStyle(el).animationName);
        check('thinking rotates the ring', spin === 'jd-spin', spin);
        await page.screenshot({ path: path.join(shots, '12-dock-thinking.png'), clip: { x: 0, y: vp.h - 260, width: vp.w, height: 260 } });
      }
      await waitFor(async () => (await panel.locator('.jd-msg.jb').count()) > 0 || (await panel.locator('.jd-err').count()) > 0, 'brain answer', 120_000);
      real = (await panel.locator('.jd-msg.jb').count()) > 0;
      if (!real) log('brain error:', await panel.locator('.jd-err').innerText());
    } catch (e) {
      log('real brain unavailable:', e instanceof Error ? e.message : e);
    }
  }
  if (!real) {
    log('injecting the answer (brain unavailable)');
    await pushToRenderer({ type: 'brain_status', status: 'thinking' });
    await pushToRenderer({ type: 'brain_tool', name: 'mcp__jarbas__list_sessions' });
    await pushToRenderer({ type: 'brain_message', text: 'Oi!', final: true });
    await pushToRenderer({ type: 'brain_status', status: 'idle' });
  }
  check('answer from the ' + (real ? 'REAL brain' : 'injected push'), true);
  await waitFor(async () => (await reactor.getAttribute('data-state')) === 'idle', 'idle again', 60_000);
  {
    const answers = await panel.locator('.jd-msg.jb').allInnerTexts();
    const finals = await panel.locator('.jd-msg.jb:not(.jd-partial)').allInnerTexts();
    check('the answer appears exactly once', finals.length === 1, JSON.stringify(answers));
    const cap = await dock.locator('.jd-cap-jarbas').innerText().catch(() => '');
    check('caption shows the final answer', cap.length > 0 && cap === finals[0]?.split('\n').join(' ').slice(0, cap.length), JSON.stringify(cap));
  }
  // A tool note (a real brain_tool push, injected: such a short turn may use no tool) and brain text that merely
  // looks like one (must stay a Jarbas bubble).
  const notesBefore = await panel.locator('.jd-tool').count();
  await pushToRenderer({ type: 'brain_tool', name: 'mcp__jarbas__read_session' });
  await pushToRenderer({ type: 'brain_message', text: '↳ send_to_session(falso)', final: false });
  await waitFor(async () => (await panel.locator('.jd-tool').count()) > notesBefore && (await panel.locator('.jd-partial').count()) > 0, 'tool note + partial');
  check('tool note from brain_tool shown as a friendly ↳ phrase', (await panel.locator('.jd-tool').last().innerText()) === '↳ lendo o que uma sessão escreveu…');
  check('brain text "↳ …" is a Jarbas bubble, not a tool note', (await panel.locator('.jd-msg.jb.jd-partial').last().innerText()) === '↳ send_to_session(falso)');
  await page.screenshot({ path: path.join(shots, '12-dock-expanded.png') });

  // ---- brain error with hint (injected: the real brain is logged in) ----
  await pushToRenderer({ type: 'brain_status', status: 'error', detail: 'Claude não está logado: rode `claude` e use /login' });
  await waitFor(async () => (await panel.locator('.jd-err').count()) > 0, 'error item');
  {
    const t = await panel.locator('.jd-err').last().innerText();
    check('error in PT-BR with actionable hint', t.includes('O Claude não está logado.') && t.includes('/login') && (await panel.locator('.jd-err code').last().innerText()) === 'claude', JSON.stringify(t));
    check('reactor error state', (await reactor.getAttribute('data-state')) === 'error');
    check('caption shows the error', (await dock.locator('.jd-cap-error').innerText()) === 'O Claude não está logado.');
  }
  await page.screenshot({ path: path.join(shots, '12-dock-error.png') });

  // ---- malicious text stays text ----
  await pushToRenderer({ type: 'brain_status', status: 'idle' });
  await pushToRenderer({ type: 'brain_message', text: '<script>window.__pwned=1</script><img src=x onerror="window.__pwned=1">\u001b[31mvermelho‮abc', final: true });
  await waitFor(async () => (await panel.locator('.jd-msg.jb:not(.jd-partial)').count()) === 2, 'evil answer');
  {
    const t = await panel.locator('.jd-msg.jb').last().innerText();
    check('malicious answer shown as text', t.includes('<script>') && !t.includes('\u001b') && !t.includes('‮'), JSON.stringify(t));
    check('no script ran / no element injected', (await page.evaluate(() => window.__pwned)) === undefined && (await panel.locator('script, img').count()) === 0);
  }

  // ---- click outside collapses ----
  await page.mouse.click(30, vp.h / 2);
  await waitFor(async () => (await panel.count()) === 0, 'collapsed by outside click');
  check('a press outside collapses', true);

  // ---- nova conversa: a rotation (closing turn, summary); the history stays, with a divider ----
  await page.keyboard.press('Control+j');
  await waitFor(async () => (await panel.count()) === 1, 'panel again');
  const before = await panel.locator('.jd-msg').count();
  await page.getByRole('button', { name: 'Nova conversa' }).click();
  await page.getByRole('button', { name: 'Começar nova conversa' }).click();
  await waitFor(async () => (await panel.locator('.jd-divider').count()) > 0, 'divider after the rotation', 120_000);
  check('"nova conversa" keeps the history and adds a divider', (await panel.locator('.jd-msg').count()) === before, await panel.innerText());
  await page.keyboard.press('Escape');

  // ---- reduced motion ----
  await pushToRenderer({ type: 'brain_status', status: 'thinking' });
  await waitFor(async () => (await reactor.getAttribute('data-state')) === 'thinking', 'thinking injected');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await sleep(200);
  // a node replaced by a re-render between the query and the read has an empty style: read again
  let anim = '';
  await waitFor(async () => (anim = await reactor.locator('.jd-r-spin').evaluate((el) => getComputedStyle(el).animationName)) !== '', 'a live reactor');
  check('prefers-reduced-motion stops the rotation', anim === 'none', anim);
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
