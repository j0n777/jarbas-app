// End-to-end proof of `camera_olhar` with the REAL Claude brain and Chromium's FAKE camera (never the physical webcam).
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/camera-look-prova.mjs [outDir]
//
// The real app on a temporary --data-dir (never the real profile), `--mute-audio`, JARBAS_TEST_VOICE=fake (the real voice
// service never starts) and Chromium's fake device (`--use-fake-device-for-media-stream`, `--use-fake-ui-for-media-stream`).
// NO JARBAS_TEST_BRAIN: the installed, logged-in `claude` CLI answers (it spends a little of the user's subscription).
// The two native confirmation boxes (turn the camera on, let Jarbas look) are answered by stubbing `dialog.showMessageBox`
// in main with Playwright's app.evaluate (same technique as system-check.mjs); the switches themselves are clicked in the real
// "Voz" dialog. Before the camera is turned on the script checks the fake-device switch is in main's command line, and right
// after it checks the open track is labelled "fake_*"; if either fails it aborts without taking a frame.
// Only Playwright into the app's own windows: no OS-level mouse/keyboard. Not part of `pnpm test`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedEffects3d, seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const out = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-camera-proof', new Date().toISOString().replace(/[:.]/g, '-')));
fs.mkdirSync(out, { recursive: true });
const logFile = path.join(out, 'run.log');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
seedEffects3d(dataDir, 'desligado'); // canvas mode with the CSS orb (no WebGL), like dock-check
const runtime = path.join(dataDir, 'run', 'daemon.json');
const userData = path.join(dataDir, 'desktop');
// The two pinned MediaPipe models (~8.6 MB) are downloaded by the app's own opt-in flow on first use; this cache (outside the repo,
// in the OS temp dir) lets later runs skip the download. Files are still SHA-256 verified by the app before use.
const modelCache = path.join(os.tmpdir(), 'jarbas-camera-proof-models');
if (fs.existsSync(modelCache)) fs.cpSync(modelCache, path.join(userData, 'vision'), { recursive: true });

const log = (...a) => {
  const line = ['[e2e]', ...a].join(' ');
  console.log(line);
  fs.appendFileSync(logFile, `${line}\n`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(ok ? 'PASS' : 'FAIL', name, detail);
};
async function waitFor(fn, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(150);
  }
}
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

const env = { ...process.env, JARBAS_TEST_VOICE: 'fake' };
delete env.JARBAS_TEST_BRAIN; // the real Claude brain
const pids = new Map();
const app = await electron.launch({
  executablePath: electronPath,
  args: [appDir, '--data-dir', dataDir, '--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  cwd: repoRoot,
  env,
});
pids.set('electron', app.process().pid);
let exitCode = 0;
const pageErrors = [];
const watched = new WeakSet();
const watch = (p) => {
  if (watched.has(p)) return;
  watched.add(p);
  p.on('pageerror', (e) => pageErrors.push(String(e.message ?? e)));
};

const dbPath = () => {
  const f = fs.readdirSync(dataDir).find((n) => n.endsWith('.db'));
  return f ? path.join(dataDir, f) : undefined;
};
/** Camera audit rows (`desktop_vision`), oldest first, read straight from the temp daemon's database. */
function visionAudit() {
  const p = dbPath();
  if (!p) return [];
  const db = new DatabaseSync(p, { readOnly: true });
  try {
    return db
      .prepare("SELECT ts, detail FROM audit WHERE action = 'desktop_vision' ORDER BY id")
      .all()
      .map((r) => {
        try {
          const d = JSON.parse(r.detail);
          return { ...(d.detail ?? d), ts: r.ts };
        } catch {
          return {};
        }
      })
      .filter((d) => d && typeof d.action === 'string' && ['on', 'off', 'look', 'look_on', 'look_off', 'model_downloaded'].includes(d.action));
  } finally {
    db.close();
  }
}
const looks = () => visionAudit().filter((d) => d.action === 'look');

try {
  const page = await app.firstWindow();
  watch(page);
  app.on('window', watch);
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  try {
    pids.set('jarbasd', JSON.parse(fs.readFileSync(runtime, 'utf8')).pid);
  } catch {
    /* best effort */
  }
  log('connected; real Claude brain (no JARBAS_TEST_BRAIN); data dir', dataDir);

  // ---- guard: the fake-device switch must be in main's command line BEFORE the camera is turned on ----
  const sw = await app.evaluate(({ app: a }) => ({
    fakeDevice: a.commandLine.hasSwitch('use-fake-device-for-media-stream'),
    fakeUi: a.commandLine.hasSwitch('use-fake-ui-for-media-stream'),
  }));
  log('command line switches in main:', JSON.stringify(sw));
  if (!sw.fakeDevice || !sw.fakeUi) throw new Error('ABORT: the fake camera flags did not reach main; refusing to open any camera');

  // ---- native dialogs: stubbed in main (answer 0 = "Ligar câmera" / "Deixar olhar"), each call recorded ----
  await app.evaluate(({ dialog }) => {
    globalThis.__boxes = [];
    dialog.showMessageBox = async (...a) => {
      const o = a[a.length - 1];
      globalThis.__boxes.push({ message: o.message, buttons: o.buttons });
      return { response: 0, checkboxChecked: false };
    };
  });
  const boxes = () => app.evaluate(() => [...globalThis.__boxes]);

  // ---- 1. the real Voz dialog: Ligar câmera, then Deixar o Jarbas olhar pela câmera ----
  await page.getByRole('button', { name: 'Abrir voz', exact: true }).click();
  const dialog = page.locator('[role="dialog"]');
  await waitFor(async () => (await dialog.locator('h2').innerText().catch(() => '')) === 'Voz', 'voice dialog');
  await dialog.getByRole('tab', { name: 'Câmera' }).click();
  const camBox = dialog.getByRole('checkbox', { name: 'Ligar câmera' });
  const lookBox = dialog.getByRole('checkbox', { name: 'Deixar o Jarbas olhar pela câmera' });
  const status = () => dialog.locator('[data-ui="vision-status"]').innerText().catch(() => '');
  await camBox.click();
  await waitFor(async () => (await status()).includes('câmera ligada'), 'câmera ligada (models may download first)', 180_000);
  const b1 = await boxes();
  check('native box 1 asked ("Ligar a câmera do Jarbas?") and the stub answered it', b1.length === 1 && b1[0].message.includes('Ligar a câmera'), JSON.stringify(b1.map((b) => b.message)));
  // cache the verified models for the next runs
  if (!fs.existsSync(modelCache) && fs.existsSync(path.join(userData, 'vision'))) fs.cpSync(path.join(userData, 'vision'), modelCache, { recursive: true });

  // the hidden vision page: the fake device must be the one in use
  let vp;
  await waitFor(async () => {
    for (const p of app.windows()) {
      watch(p);
      if (await p.evaluate(() => !!document.getElementById('cam')).catch(() => false)) {
        vp = p;
        return true;
      }
    }
    return false;
  }, 'hidden vision page', 20_000);
  const cam = await vp.evaluate(() => {
    const v = document.getElementById('cam');
    const t = v.srcObject?.getVideoTracks?.()[0];
    return { label: t?.label ?? null, w: v.videoWidth, h: v.videoHeight, settings: t?.getSettings?.() ?? null };
  });
  log('vision page track:', JSON.stringify(cam));
  if (!cam.label || !/fake/i.test(cam.label)) {
    await camBox.click().catch(() => {});
    throw new Error(`ABORT: the open camera is not the fake device (label=${cam.label}); camera turned off, no frame taken`);
  }
  check('the stream in the hidden window is Chromium\'s FAKE device', true, cam.label);
  // size log of every `resize` of the <video> (320x240 -> raised -> restored), observed from outside, no product code changed
  await vp.evaluate(() => {
    const v = document.getElementById('cam');
    window.__sizes = [];
    v.addEventListener('resize', () => window.__sizes.push([v.videoWidth, v.videoHeight, Date.now()]));
  });

  await lookBox.click();
  await waitFor(async () => (await lookBox.isChecked().catch(() => false)) === true, 'look switch on');
  const b2 = await boxes();
  check('native box 2 asked ("Deixar o Jarbas olhar pela câmera?") and the stub answered it', b2.length === 2 && b2[1].message.includes('Deixar o Jarbas olhar'), JSON.stringify(b2.map((b) => b.message)));
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog.count()) === 0, 'dialog closed');

  // ---- the conversation panel ----
  const panel = page.locator('.jd-panel');
  async function openVoice() {
    if ((await panel.count()) === 1) {
      await page.keyboard.press('Control+j');
      await waitFor(async () => (await panel.count()) === 0, 'panel closed');
    }
    await page.getByRole('button', { name: 'Abrir voz', exact: true }).click();
    await waitFor(async () => (await dialog.locator('h2').innerText().catch(() => '')) === 'Voz', 'voice dialog');
    await dialog.getByRole('tab', { name: 'Câmera' }).click();
  }
  async function say(text) {
    await waitFor(async () => (await page.locator('.jd-panel.is-closing').count()) === 0, 'panel collapse finished');
    if ((await panel.count()) !== 1) {
      await page.keyboard.press('Control+j');
      await waitFor(async () => (await panel.count()) === 1, 'conversation panel');
    }
    const input = page.locator('.jd-input');
    await input.fill(text);
    await input.press('Enter');
  }
  /** The Jarbas messages after the LAST user message that starts with `ask` (so earlier turns never leak into a reply). */
  const repliesTo = (ask) =>
    panel.locator('.jd-msg').evaluateAll((els, a) => {
      const items = els.map((e) => ({ me: e.classList.contains('me'), text: e.innerText }));
      const i = items.map((m) => m.me && m.text.startsWith(a)).lastIndexOf(true);
      return i < 0 ? [] : items.slice(i + 1).filter((m) => !m.me).map((m) => m.text);
    }, ask.slice(0, 30));
  /** Waits until a reply to `ask` exists and has stopped changing for `quietMs`. */
  async function reply(ask, what, quietMs = 7000, timeoutMs = 150_000) {
    let last = '';
    let since = Date.now();
    const end = Date.now() + timeoutMs;
    for (;;) {
      const cur = (await repliesTo(ask)).join('\n');
      if (cur !== last) {
        last = cur;
        since = Date.now();
      }
      if (cur && Date.now() - since > quietMs) return cur;
      if (Date.now() > end) throw new Error(`timeout: ${what} (last: ${last})`);
      await sleep(500);
    }
  }

  // ---- (a)(b)(c)(d): the look ----
  const looksBefore = looks().length;
  const ASK = 'Use a ferramenta de câmera e me diga em uma frase o que aparece na imagem, incluindo a cor predominante.';
  log('USER >', ASK);
  await say(ASK);
  await waitFor(() => looks().length > looksBefore, 'look audit row', 150_000);
  const r1 = await reply(ASK, 'first reply');
  log('CLAUDE >', r1);
  fs.writeFileSync(path.join(out, 'reply-1.txt'), r1);
  await page.screenshot({ path: path.join(out, 'after-look.png') });
  const l1 = looks().slice(looksBefore);
  const ok1 = l1.find((d) => d.outcome === 'ok');
  check('(a) camera_olhar ran and returned an image: audit {action:look, outcome:ok, bytes>0}', !!ok1 && ok1.bytes > 0, JSON.stringify(l1));
  const sizes = await vp.evaluate(() => window.__sizes);
  log('video resize events [w,h,tMs]:', JSON.stringify(sizes));
  const raised = sizes.some(([w, h]) => w === 1280 && h === 720);
  const restored = sizes.length > 0 && sizes.at(-1)[0] <= 640;
  check('(b) dimensions observed on the <video>: raised to 1280x720 for the capture', raised, `sizes=${JSON.stringify(sizes.map((s) => `${s[0]}x${s[1]}`))}; JPEG bytes=${ok1?.bytes} (the JPEG itself is never kept)`);
  check('(c) Claude\'s reply mentions something only visible in the image (green)', /verd|green/i.test(r1), JSON.stringify(r1));
  const after = await vp.evaluate(() => {
    const v = document.getElementById('cam');
    const t = v.srcObject?.getVideoTracks?.()[0];
    return { w: v.videoWidth, h: v.videoHeight, label: t?.label, state: t?.readyState, settings: t?.getSettings?.() };
  });
  log('vision page after capture:', JSON.stringify(after));
  await openVoice();
  const stNow = await status();
  const errCount = await dialog.locator('[data-ui="vision-error"]').count();
  check('(d) stream restored (track live, back to <=640 wide), camera still on, no vision error, no page error', restored && after.state === 'live' && after.w <= 640 && stNow.includes('câmera ligada') && errCount === 0 && pageErrors.length === 0, JSON.stringify({ after: [after.w, after.h], stNow, errCount, pageErrors }));

  // ---- (e) the look switch OFF: text-only refusal, no frame ----
  await lookBox.click(); // turning off never asks
  await waitFor(async () => (await lookBox.isChecked().catch(() => false)) === false, 'look switch off');
  check('turning the look switch off asked no native box', (await boxes()).length === 2);
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog.count()) === 0, 'dialog closed (2)');
  const okBeforeE = looks().filter((d) => d.outcome === 'ok').length;
  const askOff = 'Use a ferramenta de câmera agora e me diga o que aparece na imagem.';
  log('USER (look OFF) >', askOff);
  await sleep(4000); // out of the 3 s gap so only the switch can refuse
  await say(askOff);
  const r2 = await reply(askOff, 'refusal reply');
  log('CLAUDE (look OFF) >', r2);
  fs.writeFileSync(path.join(out, 'reply-2-off.txt'), r2);
  const okAfterE = looks().filter((d) => d.outcome === 'ok').length;
  check('(e) look OFF: no frame was taken (no new ok audit row) and the reply is a text-only refusal', okAfterE === okBeforeE && !/verd|green/i.test(r2) && /chave|desligad|não (posso|consigo)|ligar|autoriz|permit/i.test(r2), JSON.stringify({ okBeforeE, okAfterE, r2 }));

  // ---- (f) rate limit: turn it back on, ask for two looks in a row ----
  await openVoice();
  await lookBox.click();
  await waitFor(async () => (await lookBox.isChecked().catch(() => false)) === true, 'look switch on again');
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog.count()) === 0, 'dialog closed (3)');
  await sleep(4000);
  const before3 = visionAudit().filter((d) => d.action === 'look').length;
  const askTwice = 'Chame a ferramenta de câmera DUAS vezes seguidas, sem esperar nada entre as chamadas, e me copie literalmente o texto ou resultado de cada uma das duas chamadas.';
  log('USER (twice) >', askTwice);
  await say(askTwice);
  const r3 = await reply(askTwice, 'two-call reply', 9000, 180_000);
  log('CLAUDE (twice) >', r3);
  fs.writeFileSync(path.join(out, 'reply-3-twice.txt'), r3);
  const l3 = looks().slice(before3);
  log('audit rows for the two calls:', JSON.stringify(l3));
  const limited = l3.find((d) => d.outcome === 'limit');
  check('(f) the 2nd call within 3 s was refused (audit {action:look, outcome:limit})', !!limited && l3.some((d) => d.outcome === 'ok'), JSON.stringify(l3));
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  await app.close().catch(() => {});
  await waitFor(async () => !fs.existsSync(runtime), 'daemon exit', 15_000).catch(() => {});
  for (const [, p] of pids) forceKill(p);
  log('audit rows (final):', JSON.stringify(visionAudit()));
}

const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; output in ${out}`);
assert.ok(results.length > 0);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed.length > 0 || exitCode ? 1 : 0);
