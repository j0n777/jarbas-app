// End-to-end check of Plan 3E (Modo sistema), spec §6, with the scripted brain and the fake voice.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/system-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir, JARBAS_TEST_BRAIN=scripted,
// JARBAS_TEST_VOICE=fake (fixture engines and trainer, audio injected through main's TEST ONLY hook) and
// JARBAS_TEST_HOME=<tmp>/home (the stand-in for `~`: a seeded recordings session lets the fake trainer run). The native
// pickers and message boxes are stubbed from the MAIN process (app.evaluate), and what the test observes in main (the
// parent a native dialog got, setIgnoreMouseEvents calls, what main sends one window, a window's focus() calls, the
// state right before app.exit) is recorded by wrappers installed from the test; nothing in the app's code changes.
// Windows are found by their page URL (index.html, dock.html, aura.html, session.html?id=…, dialogs.html), never by
// index; the global shortcut is read with globalShortcut.isRegistered (no key is ever pressed at the OS level).
// Needs a display; not part of `pnpm test`.
//
// Part 1 scenario: the app starts in canvas mode → a mode switch is refused while the wake word retrains → "Modo
// sistema" from the island: dock (alwaysOnTop, top of the primary display) + one hidden click-through aura per display
// + hidden dialogs window (a modal child of the dock), the same process, saved + audited once, Ctrl+Shift+J registered,
// every window's webPreferences locked down → a folder picked from the dialogs window (the picker modal to it) → a
// session spawned from the dialogs window opens in its own framed window, tiled under the dock; its page learns its
// session from main and gets only its own session → a second one re-tiles (halves) → the scripted brain's own shell is a
// third (2×2) and its request's card is on the dock → with every window minimized, a request for the brain's shell
// restores only that window → a session page reloaded with a request in flight never gets the old answer, nor anything
// of another session → close question (modal to the session window): "só fechar" keeps the session (halves), "parar"
// stops it (one window at 80%) → the dock's "Voz" opens the dialogs window (the dock disabled under it); voice on;
// Esc: hidden, the dock enabled and focused; the auras appear "watching"; two claps: flash + "listening" → the X on the
// dialogs window only closes the dialog; a reloaded dialogs page keeps the window hidden → a second instance focuses the
// dock; with the dock gone, a second instance reopens the system windows → "Canvas": no system window, no shortcut, the
// sessions alive (nothing stopped), audited → a system-mode open that fails falls back to the canvas mode (saved,
// audited) → the daemon killed: a switch made while it is down is audited once it is back → quit: no shortcut, no window,
// exit code 0, no process left.
// Part 2: a jarbasd started outside the app, the app on that dir with appearance.json {mode:'system'}: it starts in
// system mode and the pairing dialog shows in the dialogs window; the window's X leaves it on screen (the real daemon
// shows a real OS notification; its code is never read here).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-system-shots'));
fs.mkdirSync(shots, { recursive: true });

const SHORTCUT = 'CommandOrControl+Shift+J';
const RENDERER_TO_MAIN = 'jarbas:r2m';
const MAIN_TO_RENDERER = 'jarbas:m2r';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const home = path.join(tmp, 'home');
const projectDir = path.join(tmp, 'proj');
fs.mkdirSync(projectDir, { recursive: true });
const runtime = path.join(dataDir, 'run', 'daemon.json');
const appearanceFile = path.join(dataDir, 'desktop', 'appearance.json');
const markers = path.join(dataDir, 'voice', 'run');
const quitFile = path.join(tmp, 'quit-snapshot.json');
/** The parent's environment without any JARBAS_* (only the test switches below reach the app). */
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('JARBAS_') && k !== 'ELECTRON_RUN_AS_NODE'));
const appEnv = { ...baseEnv, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HOME: home };

// ---- a recordings session in the temporary home (16 silent 2 s clips + index.json): the fake trainer may run ----
{
  const session = path.join(home, 'jarbas-wakeword-recordings', '20261009-120000');
  fs.mkdirSync(session, { recursive: true });
  const wav = Buffer.alloc(44 + 64_000);
  wav.write('RIFF', 0, 'latin1');
  wav.writeUInt32LE(36 + 64_000, 4);
  wav.write('WAVEfmt ', 8, 'latin1');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'latin1');
  wav.writeUInt32LE(64_000, 40);
  const clips = [];
  for (let n = 1; n <= 16; n++) {
    const file = `${String(n).padStart(2, '0')}.wav`;
    fs.writeFileSync(path.join(session, file), wav);
    clips.push({ n, file, phrase: n % 2 ? 'Jarbas' : 'ei Jarbas', recordedAt: Date.now() });
  }
  fs.writeFileSync(path.join(session, 'index.json'), JSON.stringify({ version: 1, clips }));
}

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
/** Like waitFor, but a timeout is a false result (for checks that assert the awaited state themselves). */
const reached = (fn, what, timeoutMs) => waitFor(fn, what, timeoutMs).catch(() => false);
/** A quick action behind the "Menu" button (the island's or the dock's): open the menu, choose the item. */
async function fromMenu(page, label) {
  // the menu closes when its window loses the focus (an OS window blur, e.g. right after the second-instance step):
  // open it, wait for it, and open it again once if it went away before the item was chosen
  for (let attempt = 0; ; attempt++) {
    if ((await page.locator('[role="menu"]').count()) === 0) await page.getByRole('button', { name: 'Menu', exact: true }).click();
    const open = await page
      .waitForSelector('[role="menu"]', { timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
    if (open) {
      const chosen = await page
        .getByRole('menuitem', { name: label, exact: true })
        .click({ timeout: 3_000 })
        .then(() => true)
        .catch(() => false);
      if (chosen) return;
    }
    if (attempt >= 1) throw new Error(`fromMenu: could not choose "${label}"`);
    log(`fromMenu: the menu went away before "${label}" — opening it again`);
  }
}
const alive = (pid) => {
  if (!pid) return false;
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
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return undefined;
  }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** appearance.json (AppearancePrefs, strict: src/main/appearance.ts) holds the mode plus the other preferences: compare the mode, and that nothing outside the schema was written. */
const APPEARANCE_KEYS = ['closeToTray', 'effects3d', 'islandOnMinimize', 'mode', 'trayNoticed'];
const appearanceIs = (mode) => {
  const j = readJson(appearanceFile);
  return !!j && j.mode === mode && Object.keys(j).every((k) => APPEARANCE_KEYS.includes(k));
};

// ---- synthetic audio (same shapes as voice-check.mjs): two claps ----
const SR = 16_000;
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const silence = (ms, seed = 7) => {
  const r = prng(seed);
  return Float32Array.from({ length: Math.round((ms * SR) / 1000) }, () => (r() * 2 - 1) * 0.003);
};
const clap = (seed) => {
  const r = prng(seed);
  return Float32Array.from({ length: Math.round(0.04 * SR) }, (_, i) => (r() * 2 - 1) * 0.8 * Math.exp(-i / (0.006 * SR)));
};
const concat = (...parts) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const claps = () => concat(silence(700), clap(3), silence(260), clap(4), silence(1200));

// ---- main-process observation (windows by URL; TEST ONLY voice hook) ----
const windowsInfo = (app) =>
  app.evaluate(({ BrowserWindow, screen }) => {
    // the display list through the original method (the fallback check makes the patched one throw for the manager)
    const all = globalThis.__e2eGetAll ? globalThis.__e2eGetAll() : screen.getAllDisplays();
    return {
      displays: all.map((d) => ({ id: d.id, bounds: d.bounds, workArea: d.workArea })),
      primary: screen.getPrimaryDisplay().workArea,
      // a window being destroyed while this runs (inside its own 'closed' emit) has no web contents any more: skipped
      windows: BrowserWindow.getAllWindows()
        .filter((w) => !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed())
        .map((w) => {
          const p = w.webContents.getLastWebPreferences();
          const parent = w.getParentWindow();
          return {
            id: w.webContents.id,
            url: w.webContents.getURL(),
            top: w.isAlwaysOnTop(),
            visible: w.isVisible(),
            minimized: w.isMinimized(),
            focused: w.isFocused(),
            focusable: w.isFocusable(),
            enabled: w.isEnabled(),
            bounds: w.getBounds(),
            title: w.getTitle(),
            parentUrl: parent ? parent.webContents.getURL() : null,
            modal: w.isModal(),
            prefs: p && { contextIsolation: p.contextIsolation, sandbox: p.sandbox, nodeIntegration: p.nodeIntegration, webSecurity: p.webSecurity, preload: p.preload ?? null },
          };
        }),
    };
  });
const byUrl = (info, part) => info.windows.filter((w) => w.url.includes(part));
const page = (app, part) => app.windows().find((p) => p.url().includes(part));
const waitPage = (app, part, timeoutMs = 30_000) => waitFor(() => page(app, part), `page ${part}`, timeoutMs);
const sessionUrl = (id) => `session.html?id=${encodeURIComponent(id)}`;
const request = (p, req) =>
  p.evaluate(
    (r) =>
      new Promise((resolve) => {
        const id = `e2e:${Math.random().toString(36).slice(2)}`;
        const off = window.jarbas.on((m) => {
          if (m.type === 'response' && m.id === id) {
            off();
            resolve(m);
          }
        });
        window.jarbas.send({ type: 'request', id, req: r });
      }),
    req,
  );
const sendRaw = (p, msg) => p.evaluate((m) => window.jarbas.send(m), msg);
const voiceState = (app) => app.evaluate(() => globalThis.__jarbasVoiceTest?.state());
const inject = (app, samples) => app.evaluate((_e, s) => globalThis.__jarbasVoiceTest.inject(s), Array.from(samples));
const shortcutRegistered = (app) => app.evaluate(({ globalShortcut }, s) => globalShortcut.isRegistered(s), SHORTCUT);
const trainMode = (mode) => {
  fs.mkdirSync(markers, { recursive: true });
  const f = path.join(markers, 'fake-train.txt');
  if (mode) fs.writeFileSync(f, mode);
  else fs.rmSync(f, { force: true });
};
/** Every native message box and folder picker, answered from main; each call is recorded with its parent's page URL. */
const stubNative = (app, folder) =>
  app.evaluate(({ dialog }, f) => {
    const boxes = (globalThis.__e2eBoxes = []);
    const picks = (globalThis.__e2ePicks = []);
    globalThis.__e2eBoxResponse = 0;
    const parentOf = (a) => (a.length > 1 && a[0] && typeof a[0].webContents === 'object' ? a[0].webContents.getURL() : null);
    dialog.showMessageBox = async (...a) => {
      const o = a[a.length - 1];
      boxes.push({ parent: parentOf(a), message: o.message, buttons: o.buttons, defaultId: o.defaultId, cancelId: o.cancelId });
      return { response: globalThis.__e2eBoxResponse, checkboxChecked: false };
    };
    dialog.showOpenDialog = async (...a) => {
      picks.push({ parent: parentOf(a) });
      return { canceled: false, filePaths: [f] };
    };
  }, folder);
const boxes = (app) => app.evaluate(() => [...globalThis.__e2eBoxes]);
const picks = (app) => app.evaluate(() => [...globalThis.__e2ePicks]);
/** Counts the focus() calls main makes on the window showing `part` (an instance wrapper; the call still goes through). */
const watchFocus = (app, part) =>
  app.evaluate(({ BrowserWindow }, p) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes(p));
    if (!w) return false;
    globalThis.__e2eFocus = 0;
    const orig = w.focus.bind(w);
    w.focus = () => {
      globalThis.__e2eFocus++;
      return orig();
    };
    return true;
  }, part);
const focusCalls = (app) => app.evaluate(() => globalThis.__e2eFocus ?? 0);
const closeWindow = (app, part) =>
  app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().includes(p))?.close(), part);
function auditRows() {
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
  try {
    return db
      .prepare('SELECT id, actor, action, detail FROM audit ORDER BY id')
      .all()
      .map((r) => ({ ...r, d: (() => { try { return JSON.parse(r.detail); } catch { return undefined; } })() }));
  } finally {
    db.close();
  }
}
const modeRows = () => {
  try {
    return auditRows().filter((r) => r.action === 'desktop_appearance_mode');
  } catch {
    return [];
  }
};
const inside = (r, a) => r.x >= a.x - 1 && r.y >= a.y - 1 && r.x + r.width <= a.x + a.width + 1 && r.y + r.height <= a.y + a.height + 1;
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const base = (p) => (typeof p === 'string' ? path.basename(p) : p);
/** contextIsolation, sandbox, no node, web security (getLastWebPreferences does not expose the preload path). */
const lockedDown = (w) => !!w?.prefs && w.prefs.contextIsolation === true && w.prefs.sandbox === true && w.prefs.nodeIntegration === false && w.prefs.webSecurity !== false;
const prefsText = (ws) => JSON.stringify(ws.map((w) => ({ url: w.url.replace(/^.*\//, ''), ...w.prefs, preload: base(w.prefs?.preload) })));
/** Which preload ran in a page, by what it exposed: the main one (window.jarbas) or the aura's (window.jarbasAura). */
const surface = (p) => p.evaluate(() => ({ jarbas: typeof window.jarbas, aura: typeof window.jarbasAura, keys: window.jarbasAura ? Object.keys(window.jarbasAura) : [], node: typeof window.require + typeof window.process }));
const mainPreload = (s) => s.jarbas === 'object' && s.aura === 'undefined' && s.node === 'undefinedundefined';
const auraPreload = (s) => s.jarbas === 'undefined' && s.aura === 'object' && same(s.keys, ['on']) && s.node === 'undefinedundefined';
const coversDisplays = (info) => {
  const auras = byUrl(info, 'aura.html');
  return auras.length === info.displays.length && info.displays.every((d) => auras.some((a) => same(a.bounds, d.bounds)));
};
const auraBoundsText = (info) => JSON.stringify({ auras: byUrl(info, 'aura.html').map((a) => a.bounds), displays: info.displays.map((d) => ({ bounds: d.bounds, workArea: d.workArea })) });

const pids = new Map();
let app;
let exitCode = 0;
let stderrText = '';
const t0 = Date.now();
try {
  app = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir], cwd: repoRoot, env: appEnv });
  pids.set('electron', app.process().pid);
  app.process().stderr?.on('data', (d) => {
    stderrText += String(d);
  });
  const canvas = await waitPage(app, 'index.html');
  await canvas.waitForSelector('.jc-canvas');
  await canvas.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  pids.set('jarbasd', readJson(runtime).pid);
  log('connected (canvas)');
  await stubNative(app, projectDir);
  // the same Electron process all along: a marker set now must still be there after every switch
  const marker = await app.evaluate(() => (globalThis.__e2eMarker = Math.random().toString(36).slice(2)));
  const sameProcess = async () => app.process().pid === pids.get('electron') && (await app.evaluate(() => globalThis.__e2eMarker)) === marker;
  {
    const info = await windowsInfo(app);
    const c = byUrl(info, 'index.html');
    check('the app starts in canvas mode (default), no dock/aura/dialogs/session windows', c.length === 1 && ['dock.html', 'aura.html', 'dialogs.html', 'session.html'].every((p) => byUrl(info, p).length === 0));
    check('the canvas window is not alwaysOnTop', c[0] && !c[0].top);
    const s = await surface(canvas);
    check('the canvas webPreferences: contextIsolation, sandbox, no node integration, web security; the main preload (window.jarbas, no aura API, no node)', lockedDown(c[0]) && mainPreload(s), `${prefsText(c)} ${JSON.stringify(s)}`);
    check('the global shortcut is not registered in canvas mode', (await shortcutRegistered(app)) === false);
    check('no appearance.json written on a first run in canvas mode (or it says canvas)', !fs.existsSync(appearanceFile) || appearanceIs('canvas'));
  }

  // ---- 0. a mode switch is refused while the wake word retrains ----
  {
    trainMode('#slow');
    await sendRaw(canvas, { type: 'voice_setup', action: 'open', step: 'train' });
    await sendRaw(canvas, { type: 'voice_setup', action: 'train' });
    const training = await reached(async () => (await voiceState(app))?.setup?.phase === 'training', 'retraining', 20_000);
    check('(control) the fake trainer is retraining the wake word (seeded recordings, #slow)', !!training, JSON.stringify((await voiceState(app))?.setup?.phase));
    await canvas.locator('[data-ui="island"]').hover();
    await fromMenu(canvas, 'Modo sistema');
    const box =await reached(async () => (await boxes(app)).find((b) => /retreino/.test(b.message ?? '')), 'refusal box', 10_000);
    await sleep(1000);
    const info = await windowsInfo(app);
    check('"Modo sistema" while retraining: the native "espere o retreino" box (modal to the canvas)', !!box && box.parent?.includes('index.html'), JSON.stringify(box));
    check('…and nothing switched: the canvas stays, no dock, nothing saved, nothing audited, no shortcut', byUrl(info, 'index.html').length === 1 && byUrl(info, 'dock.html').length === 0 && (!fs.existsSync(appearanceFile) || appearanceIs('canvas')) && modeRows().length === 0 && (await shortcutRegistered(app)) === false);
    await sendRaw(canvas, { type: 'voice_setup', action: 'cancel' });
    const stopped = await reached(async () => !['training', 'verifying'].includes((await voiceState(app))?.setup?.phase), 'retraining cancelled', 20_000);
    await sendRaw(canvas, { type: 'voice_setup', action: 'close' });
    trainMode('');
    check('(cleanup) the retraining is cancelled', !!stopped);
    await canvas.mouse.move(5, 500);
  }

  // ---- 1. "Modo sistema" from the island: dock, auras, dialogs; saved; audited; the same process ----
  await app.evaluate(({ BrowserWindow }) => {
    // setIgnoreMouseEvents has no getter: every call is recorded per web contents (the call still goes through)
    const rec = (globalThis.__e2eIgnore = {});
    const orig = BrowserWindow.prototype.setIgnoreMouseEvents;
    BrowserWindow.prototype.setIgnoreMouseEvents = function (on, opts) {
      rec[this.webContents.id] = on;
      return orig.call(this, on, opts);
    };
  });
  await canvas.locator('[data-ui="island"]').hover();
  await fromMenu(canvas, 'Modo sistema');
  let dockPage = await waitPage(app, 'dock.html');
  await dockPage.waitForSelector('[data-ui="dock-bar"]');
  await waitFor(async () => byUrl(await windowsInfo(app), 'index.html').length === 0, 'canvas window gone');
  // every system window (dock, one aura per display, dialogs) exists before the snapshot is judged
  const info1 = await waitFor(async () => {
    const i = await windowsInfo(app);
    return byUrl(i, 'dock.html').length === 1 && byUrl(i, 'dialogs.html').length === 1 && byUrl(i, 'aura.html').length === i.displays.length ? i : false;
  }, 'system windows');
  const dock = byUrl(info1, 'dock.html')[0];
  check('the switch happens at runtime in the same process (no relaunch)', await sameProcess());
  check('the dock exists: alwaysOnTop, visible, 44 px high at the top of the primary display', !!dock && dock.top && dock.visible && dock.bounds.height === 44 && dock.bounds.y === info1.primary.y && inside(dock.bounds, info1.primary), JSON.stringify(dock && { bounds: dock.bounds, top: dock.top, visible: dock.visible }));
  const auras = byUrl(info1, 'aura.html');
  check('one aura per display: alwaysOnTop, hidden while the voice is off, not focusable', auras.length === info1.displays.length && auras.every((a) => a.top && !a.visible && !a.focusable), JSON.stringify(auras.map((a) => ({ top: a.top, visible: a.visible, focusable: a.focusable }))));
  check("each aura window covers its display's bounds (spec §3: display.bounds, the taskbar strip included)", coversDisplays(info1), auraBoundsText(info1));
  const ignore = await app.evaluate(() => ({ ...globalThis.__e2eIgnore }));
  check('every aura window is click-through (setIgnoreMouseEvents(true)); no other window is', auras.every((a) => ignore[a.id] === true) && info1.windows.filter((w) => !w.url.includes('aura.html')).every((w) => ignore[w.id] !== true), JSON.stringify(ignore));
  const dialogsWin = byUrl(info1, 'dialogs.html')[0];
  check('the dialogs window exists hidden, a modal child of the dock (parent = dock.html, isModal)', !!dialogsWin && !dialogsWin.visible && dialogsWin.parentUrl?.includes('dock.html') && dialogsWin.modal === true, JSON.stringify(dialogsWin && { parent: dialogsWin.parentUrl, modal: dialogsWin.modal, visible: dialogsWin.visible }));
  check('alwaysOnTop only for the dock and the auras (the dialogs window: owned modal of the dock, ruled)', info1.windows.filter((w) => w.top).every((w) => w.url.includes('dock.html') || w.url.includes('aura.html') || w.url.includes('dialogs.html')), JSON.stringify(info1.windows.filter((w) => w.top).map((w) => w.url.replace(/^.*\//, ''))));
  {
    const pages = { dock: await surface(dockPage), dialogs: await surface(await waitPage(app, 'dialogs.html')), auras: await Promise.all(app.windows().filter((p) => p.url().includes('aura.html')).map(surface)) };
    check('webPreferences locked down (contextIsolation, sandbox, no node integration, web security) for the dock, the dialogs window and every aura', lockedDown(dock) && lockedDown(dialogsWin) && auras.every((a) => lockedDown(a)), prefsText([dock, dialogsWin, ...auras].filter(Boolean)));
    check('the main preload only in the dock and dialogs pages; the aura preload only in the aura pages (one per display)', mainPreload(pages.dock) && mainPreload(pages.dialogs) && pages.auras.length === auras.length && pages.auras.every(auraPreload), JSON.stringify(pages));
  }
  check('appearance.json saved {mode:"system"}', appearanceIs('system'), JSON.stringify(readJson(appearanceFile)));
  check('audited desktop_appearance_mode {mode:"system"} once (an enum only)', !!(await reached(() => modeRows().length === 1 && same(modeRows()[0].d, { mode: 'system' }), 'audit', 10_000)), JSON.stringify(modeRows().map((r) => r.detail)));
  check('the global shortcut Ctrl+Shift+J is registered in system mode', (await shortcutRegistered(app)) === true);
  await waitFor(async () => (await dockPage.locator('.jk-pill').count()) === 1, 'dock connected');
  {
    const actions = (await dockPage.locator('.jk-bar .jk-action').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label') ?? b.textContent))).join('|');
    const pill = (await dockPage.locator('.jk-pill').innerText()).trim();
    check('the dock shows "Nenhuma sessão" (only non-zero counts) and only "Nova sessão", "Recolher para a ilha" and "Menu"', pill === 'Nenhuma sessão' && actions === 'Nova sessão|Recolher para a ilha|Menu', `${pill} / ${actions}`);
    check('no autonomy chip at the default level in the dock', (await dockPage.locator('.ji-autonomy').count()) === 0);
  }
  // the window follows the bar's width (dock_resize): wait for it before the picture
  {
    const sizes = async () => ({ win: byUrl(await windowsInfo(app), 'dock.html')[0]?.bounds.width ?? 0, ...(await dockPage.evaluate(() => ({ bar: document.querySelector('.jk-bar').scrollWidth, vw: innerWidth }))) });
    const wide = await reached(async () => {
      const s = await sizes();
      return s.win >= s.bar && s.vw >= s.bar;
    }, 'dock as wide as its bar', 5_000);
    check('the dock window is as wide as its bar (nothing clipped)', !!wide, JSON.stringify(await sizes()));
  }
  await dockPage.screenshot({ path: path.join(shots, '3e-dock.png') });
  // the dock's Menu drops below the bar: the window grows to fit it and shrinks back when it closes
  {
    const heightOf = async () => byUrl(await windowsInfo(app), 'dock.html')[0]?.bounds.height;
    await dockPage.getByRole('button', { name: 'Menu', exact: true }).click();
    await dockPage.waitForSelector('[role="menu"]');
    const groups = await dockPage.locator('[role="menu"] [role="group"]').evaluateAll((gs) =>
      gs.map((g) => `${document.getElementById(g.getAttribute('aria-labelledby'))?.textContent}: ${[...g.querySelectorAll('[role="menuitem"] .jq-label')].map((m) => m.textContent).join(', ')}`),
    );
    check(
      'the dock Menu lists Trabalho / Mente / Capacidades / Voz e autonomia / Sistema, "Sair do Jarbas" last',
      groups.join(' | ') === 'Trabalho: Tarefas, Sessões, Sessões externas, Projetos | Mente: Memória | Capacidades: Cérebro, Conexões, Skills, Rotinas, Outros agentes, Celular | Voz e autonomia: Voz, Autonomia | Sistema: Backup, Painel (HUD), Ajuda e tutorial, O que pedir, Recolher para a ilha, Canvas, Sair do Jarbas',
      groups.join(' | '),
    );
    const menuBottom = await dockPage.evaluate(() => Math.ceil(document.querySelector('[role="menu"]').getBoundingClientRect().bottom));
    const grown = await reached(async () => (await heightOf()) >= menuBottom, 'dock grown for the menu', 10_000);
    check('the dock window grows to show the whole menu (dock_resize counts it)', !!grown && menuBottom > 44, JSON.stringify({ height: await heightOf(), menuBottom }));
    await sleep(400); // past the menu's opening animation
    await dockPage.screenshot({ path: path.join(shots, '3e-dock-menu.png') });
    await dockPage.keyboard.press('Escape');
    await dockPage.waitForSelector('[role="menu"]', { state: 'detached' });
    check('Esc closes the dock menu and the focus stays on the Menu button', (await dockPage.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Menu');
    check('…and the dock shrinks back to the bar', !!(await reached(async () => (await heightOf()) === 44, 'dock back to 44', 10_000)), String(await heightOf()));
  }

  // ---- 2. sessions: a framed window per session, tiled under the dock ----
  const dialogsPage = await waitPage(app, 'dialogs.html');
  await dialogsPage.evaluate(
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
  const pick = (await picks(app)).at(-1);
  check('pick-folder from the dialogs window: the stubbed picker got the dialogs window as its parent', pick?.parent?.includes('dialogs.html') === true, JSON.stringify(pick));
  const reg = await request(dialogsPage, { type: 'register_project', root: projectDir, name: 'e2e' });
  check("project registered through the dialogs window's own channel (responses routed per window)", reg.ok === true, JSON.stringify(reg.error ?? ''));
  const s1 = await request(dialogsPage, { type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: projectDir, title: 'front build' } });
  const id1 = s1.result.id;
  const p1 = await waitPage(app, sessionUrl(id1));
  await p1.waitForSelector('.xterm');
  // everything main sends the first session window from now on is recorded (no other session may ever reach it)
  await app.evaluate(({ BrowserWindow }, part) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes(part));
    const sent = (globalThis.__e2eSent = []);
    const orig = w.webContents.send.bind(w.webContents);
    w.webContents.send = (channel, ...a) => {
      if (sent.length < 20_000) sent.push(`${channel} ${JSON.stringify(a[0])}`);
      return orig(channel, ...a);
    };
  }, sessionUrl(id1));
  const w1 = await waitFor(async () => byUrl(await windowsInfo(app), sessionUrl(id1)).find((w) => w.visible), 'session window 1');
  const area1 = (await windowsInfo(app)).primary;
  const titled = await reached(async () => byUrl(await windowsInfo(app), sessionUrl(id1))[0]?.title === 'front build', 'native title', 10_000);
  check("a new session opens its own framed window (no parent, not alwaysOnTop), titled by the session (native title from main), inside the dock's display under the dock", !w1.top && w1.parentUrl === null && !!titled && inside(w1.bounds, area1) && w1.bounds.y >= dock.bounds.y + dock.bounds.height, JSON.stringify(w1.bounds));
  {
    const s = await surface(p1);
    check('the session window webPreferences: locked down; the main preload (window.jarbas, no aura API)', lockedDown(w1) && mainPreload(s), `${prefsText([w1])} ${JSON.stringify(s)}`);
  }
  check('one window: centred at 80% of the area', Math.abs(w1.bounds.width - Math.floor(area1.width * 0.8)) <= 1, String(w1.bounds.width));
  check('the session page knows its session from main (session_id after whoami)', (await p1.locator('.jsp-root').getAttribute('data-session')) === id1 && (await p1.title()) === 'front build');
  await waitFor(async () => (await p1.locator('.jw-badge', { hasText: 'rodando' }).count()) === 1, 'session 1 running', 30_000);
  const s2 = await request(dialogsPage, { type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: projectDir, title: 'api server' } });
  const id2 = s2.result.id;
  await waitPage(app, sessionUrl(id2));
  const tiled = await waitFor(async () => {
    const i = await windowsInfo(app);
    const a = byUrl(i, sessionUrl(id1))[0];
    const b = byUrl(i, sessionUrl(id2))[0];
    return a && b && Math.abs(a.bounds.width - b.bounds.width) <= 1 && !overlap(a.bounds, b.bounds) ? { a, b } : false;
  }, 'two windows tiled');
  check('a second session re-tiles: two equal halves, not overlapping', !!tiled, tiled ? JSON.stringify([tiled.a.bounds, tiled.b.bounds]) : '');
  check('the dock counts both', !!(await reached(async () => /2 rodando/.test(await dockPage.locator('.jk-pill').innerText()), 'counts', 10_000)));
  {
    const own = await request(p1, { type: 'list_sessions' });
    check('a session window\'s list_sessions holds only its own session, without initialPrompt', own.ok === true && Array.isArray(own.result) && own.result.length === 1 && own.result[0].id === id1 && !('initialPrompt' in own.result[0]), JSON.stringify(own.ok ? own.result.map((s) => s.id) : own.error));
    const foreign = await request(p1, { type: 'send_keys', sessionId: id2, data: 'x' });
    const other = await request(p1, { type: 'list_brain_requests' });
    check('a session window may not act on another session nor ask outside its list (answered with a refusal)', foreign.ok === false && other.ok === false, JSON.stringify([foreign.error, other.error]));
  }
  await dockPage.screenshot({ path: path.join(shots, '3e-dock-two-sessions.png') });

  // ---- 2b. "Ver sessão" in a task's card raises that session's window; the camera indicator's message opens Voz on Câmera ----
  {
    const card = dialogsPage.locator('[role="dialog"][aria-modal="true"]');
    const shown = async () => byUrl(await windowsInfo(app), 'dialogs.html')[0]?.visible === true;
    const task = await request(dialogsPage, { type: 'create_task', title: 'Tarefa do modo sistema' });
    const linked = await request(dialogsPage, { type: 'link_session', taskId: task.result?.id, sessionId: id1 });
    await fromMenu(dockPage, 'Tarefas');
    await waitFor(shown, 'tasks dialog window');
    await card.getByRole('button', { name: /Tarefa do modo sistema/ }).first().click();
    await watchFocus(app, `session.html?id=${id1}`);
    await card.getByRole('button', { name: /^Ver a sessão/ }).click();
    const raised = await reached(async () => !(await shown()) && (await focusCalls(app)) > 0, 'session window focused', 8_000);
    check('"Ver sessão" in system mode: the dialogs window goes away and the session window gets the focus', linked.ok === true && !!raised, JSON.stringify({ linked: linked.ok, shown: await shown(), calls: await focusCalls(app) }));
    await sendRaw(dockPage, { type: 'dialog_open', kind: 'voice', tab: 'camera' });
    await waitFor(shown, 'Voz dialog window');
    const tab = await reached(async () => (await card.getByRole('tab', { name: 'Câmera' }).getAttribute('aria-selected')) === 'true', 'Câmera tab', 5_000);
    check("the dock's camera indicator opens Voz on the Câmera tab", !!tab);
    await dialogsPage.keyboard.press('Escape');
    await waitFor(async () => !(await shown()), 'dialogs window hidden again');
  }

  // ---- 3. focus policy: a brain request brings the (minimized) window of its session to the front ----
  // The scripted brain's "no shell: C @ pasta" spawns its own shell ("shell do Jarbas", once per folder) and asks a
  // send_to_session for it: a third window appears (2×2 grid) and the request names that session.
  // never awaited bare: a failure path must not leave an unhandled rejection that skips the cleanup
  const say1 = request(dialogsPage, { type: 'brain_say', text: `no shell: echo ok @ ${projectDir}` }).catch(() => {});
  const req1 = await waitFor(async () => {
    const r = await request(dockPage, { type: 'list_brain_requests' });
    return r.ok ? r.result.find((x) => x.action === 'send_to_session' && x.sessionId) : undefined;
  }, 'brain request (send_to_session)', 30_000);
  const id3 = req1.sessionId;
  await waitPage(app, sessionUrl(id3));
  const grid = await waitFor(async () => {
    const ws = byUrl(await windowsInfo(app), 'session.html').filter((w) => w.visible);
    if (ws.length !== 3) return false;
    const ok = ws.every((a) => ws.every((b) => a === b || !overlap(a.bounds, b.bounds))) && new Set(ws.map((w) => w.bounds.y)).size === 2;
    return ok ? ws : false;
  }, 'three windows in a 2×2 grid');
  check("the brain's own shell is a third window; three windows form a 2×2 grid (two rows, no overlap)", !!grid, grid ? JSON.stringify(grid.map((w) => w.bounds)) : '');
  {
    const ws = byUrl(await windowsInfo(app), 'session.html');
    check('no session window is alwaysOnTop', ws.length === 3 && ws.every((w) => w.top === false), JSON.stringify(ws.map((w) => w.top)));
  }
  check('the request card is on the dock', (await reached(async () => (await dockPage.locator('.ji-approval').count()) >= 1, 'card', 10_000)) !== false);
  await request(dockPage, { type: 'brain_confirm', requestId: req1.id, approve: false });
  await waitFor(async () => (await dockPage.locator('.ji-approval').count()) === 0, 'card gone', 10_000);
  await say1;
  // every window minimized; a new request for the brain's shell restores only that one
  await app.evaluate(({ BrowserWindow }) => {
    for (const w of BrowserWindow.getAllWindows()) if (w.webContents.getURL().includes('session.html')) w.minimize();
  });
  await waitFor(async () => byUrl(await windowsInfo(app), 'session.html').every((w) => w.minimized), 'all minimized');
  // a confirmation never takes the keyboard (the user may be typing in another terminal): counted focus() calls on
  // that window, and its taskbar flash
  await watchFocus(app, sessionUrl(id3));
  await app.evaluate(({ BrowserWindow }, p) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes(p));
    globalThis.__e2eFlash = 0;
    if (!w) return;
    const orig = w.flashFrame.bind(w);
    w.flashFrame = (on) => {
      if (on) globalThis.__e2eFlash++;
      return orig(on);
    };
  }, sessionUrl(id3));
  const say2 = request(dialogsPage, { type: 'brain_say', text: `no shell: echo again @ ${projectDir}` }).catch(() => {});
  const req2 = await waitFor(async () => {
    const r = await request(dockPage, { type: 'list_brain_requests' });
    return r.ok ? r.result.find((x) => x.action === 'send_to_session' && x.sessionId === id3) : undefined;
  }, "second brain request for the brain's shell", 30_000);
  const front = await reached(async () => {
    const w = byUrl(await windowsInfo(app), sessionUrl(id3))[0];
    return w && !w.minimized && w.visible ? w : false;
  }, 'window restored', 10_000);
  const others = byUrl(await windowsInfo(app), 'session.html').filter((w) => !w.url.includes(encodeURIComponent(id3)));
  check('a confirmation request restores and fronts the window of ITS session; the others stay minimized', !!front && others.length === 2 && others.every((w) => w.minimized), JSON.stringify({ front: front && { minimized: front.minimized, focused: front.focused }, others: others.map((w) => w.minimized) }));
  {
    const flashes = await app.evaluate(() => globalThis.__e2eFlash ?? 0);
    const calls = await focusCalls(app);
    check('…without taking the keyboard: no focus() on it, not focused, its taskbar button flashed', !!front && calls === 0 && !front.focused && flashes >= 1, JSON.stringify({ focusCalls: calls, focused: front && front.focused, flashes }));
  }
  await request(dockPage, { type: 'brain_confirm', requestId: req2.id, approve: false });
  await say2;
  await app.evaluate(({ BrowserWindow }) => {
    for (const w of BrowserWindow.getAllWindows()) if (w.webContents.getURL().includes('session.html') && w.isMinimized()) w.restore();
  });

  // ---- 3b. a session page reloaded with a request in flight: the old answer is dropped; nothing foreign reaches it ----
  {
    // main reloads the page right after the app's own handler has tagged and forwarded this one request
    await app.evaluate(({ ipcMain }, channel) => {
      globalThis.__e2eReloadOn = 'e2e:inflight';
      ipcMain.on(channel, (e, raw) => {
        if (globalThis.__e2eReloadOn && raw?.type === 'request' && raw.id === globalThis.__e2eReloadOn) {
          globalThis.__e2eReloadOn = undefined;
          e.sender.reload();
        }
      });
    }, RENDERER_TO_MAIN);
    const before = stderrText.split('response for a previous load of the page dropped').length;
    await p1.evaluate(() => {
      window.__e2eGotInflight = false;
      window.jarbas.send({ type: 'request', id: 'e2e:inflight', req: { type: 'list_sessions' } });
    });
    const dropped = await reached(() => stderrText.split('response for a previous load of the page dropped').length > before, 'stale answer dropped', 10_000);
    await p1.waitForSelector('.xterm', { timeout: 30_000 });
    const back = await reached(async () => (await p1.locator('.jsp-root').getAttribute('data-session').catch(() => null)) === id1, 'reloaded page ready', 15_000);
    const sent = await app.evaluate(() => [...globalThis.__e2eSent]);
    const inflightAnswers = sent.filter((s) => s.includes('"e2e:inflight"'));
    check('a session page reloaded with a request in flight: the old answer is dropped (previous page load) and never sent to the new page', !!dropped && inflightAnswers.length === 0, JSON.stringify({ dropped: !!dropped, sent: inflightAnswers.length }));
    check('…the reloaded page asks whoami again and shows its own session', !!back);
    const leaked = sent.filter((s) => s.includes(id2) || s.includes(id3));
    check('nothing main sent the session window ever named another session (lists filtered, pushes routed)', sent.length > 0 && leaked.length === 0, `${sent.length} messages, ${leaked.length} with another session's id`);
  }

  // ---- 4. closing a window asks (modal to it): "só fechar" keeps the session; "parar" stops it ----
  await app.evaluate(() => {
    globalThis.__e2eBoxResponse = 1;
  });
  const boxes0 = (await boxes(app)).length;
  await closeWindow(app, sessionUrl(id2));
  await waitFor(async () => byUrl(await windowsInfo(app), sessionUrl(id2)).length === 0, 'window 2 closed');
  {
    const q = (await boxes(app)).slice(boxes0).at(-1);
    check('the close question: "Parar a sessão ou só fechar a janela?", Cancelar / Só fechar a janela / Parar a sessão, modal to the session window', !!q && q.message === 'Parar a sessão ou só fechar a janela?' && same(q.buttons, ['Cancelar', 'Só fechar a janela', 'Parar a sessão']) && q.defaultId === 1 && q.cancelId === 0 && q.parent?.includes(encodeURIComponent(id2)), JSON.stringify(q));
  }
  const list1 = await request(dockPage, { type: 'list_sessions' });
  check('"Só fechar a janela": the window is gone, the session still runs in the daemon', list1.ok && list1.result.some((s) => s.id === id2 && s.status === 'running'));
  const pair = await reached(async () => {
    const ws = byUrl(await windowsInfo(app), 'session.html');
    return ws.length === 2 && Math.abs(ws[0].bounds.width - ws[1].bounds.width) <= 1 && !overlap(ws[0].bounds, ws[1].bounds) ? ws : false;
  }, 'two windows re-tiled as halves');
  check('…and the two remaining windows are re-tiled as halves', !!pair);
  await app.evaluate(() => {
    globalThis.__e2eBoxResponse = 2;
  });
  await closeWindow(app, sessionUrl(id1));
  await waitFor(async () => byUrl(await windowsInfo(app), sessionUrl(id1)).length === 0, 'window 1 closed');
  const stopped = await reached(async () => {
    const r = await request(dockPage, { type: 'list_sessions' });
    return r.ok && r.result.some((s) => s.id === id1 && (s.status === 'stopped' || s.status === 'done'));
  }, 'session 1 stopped', 30_000);
  check('"Parar a sessão": the session is stopped through the daemon', !!stopped);
  const one = await reached(async () => {
    const ws = byUrl(await windowsInfo(app), 'session.html');
    return ws.length === 1 && Math.abs(ws[0].bounds.width - Math.floor(area1.width * 0.8)) <= 1 ? ws[0] : false;
  }, 'one window at 80%', 10_000);
  check("…and the last window (the brain's shell) is re-tiled alone at 80%", !!one, JSON.stringify(byUrl(await windowsInfo(app), 'session.html').map((w) => w.bounds)));
  await app.evaluate(() => {
    globalThis.__e2eBoxResponse = 0;
  });

  // ---- 5. the dialogs window: "Voz" (the dock disabled under it); voice on; Esc → hidden, dock enabled and focused ----
  const dlg = dialogsPage.locator('[role="dialog"][aria-modal="true"]');
  const dialogsShown = async () => byUrl(await windowsInfo(app), 'dialogs.html')[0]?.visible === true;
  await fromMenu(dockPage, 'Voz');
  await waitFor(dialogsShown, 'dialogs window shown');
  await waitFor(async () => (await dlg.locator('h2').innerText().catch(() => '')) === 'Voz', 'Voz dialog');
  {
    const i = await windowsInfo(app);
    check('the dock\'s "Voz" opens the Voz dialog in the dialogs window, the dock disabled under the modal', byUrl(i, 'dialogs.html')[0]?.visible === true && byUrl(i, 'dock.html')[0]?.enabled === false, JSON.stringify({ dockEnabled: byUrl(i, 'dock.html')[0]?.enabled }));
  }
  await dlg.getByRole('tab', { name: 'Tela e app' }).click();
  check('the mode radios show "Modo sistema" checked', await dlg.getByRole('radio', { name: /Modo sistema/ }).isChecked());
  // the hidden audio window's "ready" (its capture graph is up): counted on the audio channel, observation only
  await app.evaluate(({ ipcMain }) => {
    globalThis.__e2eAudioReady = 0;
    ipcMain.on('jarbas:audio:a2m', (_e, m) => {
      if (m?.type === 'ready') globalThis.__e2eAudioReady++;
    });
  });
  await dlg.getByRole('tab', { name: 'Geral' }).click();
  await dlg.getByRole('checkbox', { name: 'Voz ligada' }).click();
  const on = await reached(async () => {
    const s = await voiceState(app);
    return s?.enabled && s.phase === 'sleeping' && s.mic === 'watching' && (await app.evaluate(() => globalThis.__e2eAudioReady)) > 0;
  }, 'voice on', 20_000);
  check('the voice turns on from the dialogs window', !!on);
  await dialogsPage.screenshot({ path: path.join(shots, '3e-dialogs-voz.png') });
  await watchFocus(app, 'dock.html');
  const dialogsHadFocus = byUrl(await windowsInfo(app), 'dialogs.html')[0]?.focused === true;
  await dialogsPage.keyboard.press('Escape');
  await waitFor(async () => !(await dialogsShown()), 'dialogs window hidden');
  {
    const ok = await reached(async () => {
      const d = byUrl(await windowsInfo(app), 'dock.html')[0];
      return d?.enabled && (await focusCalls(app)) > 0;
    }, 'dock enabled and focused', 5_000);
    const d = byUrl(await windowsInfo(app), 'dock.html')[0];
    // isFocused()/dialogsHadFocus only in the detail: the Windows foreground lock can make them false when another app
    // is in the foreground; what main does (focus() on the dock) is what is asserted
    check('after the dialog closes: the dialogs window hidden, the dock enabled and given the focus back by main (focus() called)', !!ok, JSON.stringify({ dialogsHadFocus, enabled: d?.enabled, focused: d?.focused, focusCalls: await focusCalls(app) }));
  }
  const aurasOn = await reached(async () => byUrl(await windowsInfo(app), 'aura.html').every((a) => a.visible), 'auras visible', 10_000);
  check('with the voice watching, every aura is shown', !!aurasOn);
  {
    const i = await windowsInfo(app);
    check('the auras stay unfocusable and alwaysOnTop once shown', byUrl(i, 'aura.html').every((a) => !a.focusable && a.top && !a.focused));
    check("each aura window still covers its display's bounds once shown", !!aurasOn && coversDisplays(i), auraBoundsText(i));
  }
  const auraPage = await waitPage(app, 'aura.html');
  await auraPage.evaluate(() => {
    const seen = [];
    window.__e2eAura = seen;
    const el = document.getElementById('aura');
    const rec = () => seen.push({ state: el.dataset.state, phase: el.dataset.phase, wake: el.classList.contains('is-wake'), at: Date.now() });
    new MutationObserver(rec).observe(el, { attributes: true });
    rec();
  });
  check('the aura reads "watching" (faint) and has no text', !!(await reached(async () => (await auraPage.locator('#aura').getAttribute('data-state')) === 'watching', 'aura watching', 5_000)) && (await auraPage.evaluate(() => document.body.innerText.trim())) === '');
  await auraPage.screenshot({ path: path.join(shots, '3e-aura-watching.png') });
  await sleep(1500); // the capture graph settles (voice-check.mjs waits the same after an unmute)
  await inject(app, claps());
  const listened = await reached(async () => (await auraPage.evaluate(() => window.__e2eAura)).some((x) => x.state === 'listening'), 'aura listening', 10_000);
  const seen = await auraPage.evaluate(() => window.__e2eAura);
  check('two claps: the aura flashes once (is-wake) and reads "listening"', !!listened && seen.some((x) => x.wake), JSON.stringify({ aura: seen.slice(-4), voice: (await voiceState(app))?.phase }));
  await auraPage.screenshot({ path: path.join(shots, '3e-aura-listening.png') });
  check('the aura page has no pointer events either', (await auraPage.evaluate(() => getComputedStyle(document.body).pointerEvents)) === 'none');
  await reached(async () => (await voiceState(app))?.phase === 'sleeping', 'voice asleep again', 25_000);

  // ---- 6. the dialogs window: the X only closes the dialog; a reloaded page keeps the window hidden ----
  {
    await fromMenu(dockPage, 'Tarefas');
    await waitFor(dialogsShown, 'dialogs window shown (Tarefas)');
    await waitFor(async () => (await dlg.count()) === 1, 'Tarefas dialog');
    await closeWindow(app, 'dialogs.html');
    const hidden = await reached(async () => !(await dialogsShown()) && (await dlg.count()) === 0, 'dialog closed by the X', 10_000);
    check('the X on the dialogs window closes the dialog (Esc on it) and the page hides the window; the window itself stays', !!hidden && byUrl(await windowsInfo(app), 'dialogs.html').length === 1);
    await fromMenu(dockPage, 'Tarefas');
    await waitFor(dialogsShown, 'dialogs window shown again');
    await waitFor(async () => (await dlg.count()) === 1, 'Tarefas dialog again');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('dialogs.html')).webContents.reload());
    const hiddenAtOnce = await reached(async () => !(await dialogsShown()), 'hidden on reload', 3_000);
    await dialogsPage.waitForFunction(() => !!window.jarbas && document.readyState === 'complete', null, { timeout: 20_000 });
    await sleep(1500);
    check('a reloaded dialogs page: the window is hidden at once and stays hidden (the new page has no dialog to report)', !!hiddenAtOnce && !(await dialogsShown()) && byUrl(await windowsInfo(app), 'dock.html')[0]?.enabled === true);
    await fromMenu(dockPage, 'Tarefas');
    const again = await reached(async () => (await dialogsShown()) && (await dlg.count()) === 1, 'dialog after reload', 10_000);
    check('…and the reloaded page shows the next dialog again (it reports dialog_visible)', !!again);
    await dialogsPage.keyboard.press('Escape');
    await waitFor(async () => !(await dialogsShown()), 'dialogs hidden');
  }

  // ---- 7. a second instance: focuses the dock; with the dock gone, reopens the system windows ----
  const secondInstance = async () => {
    const child = spawn(electronPath, [appDir, '--data-dir', dataDir], { cwd: repoRoot, env: appEnv, stdio: 'ignore', windowsHide: true });
    pids.set(`second-${child.pid}`, child.pid);
    const code = await new Promise((resolve) => {
      const t = setTimeout(() => resolve('timeout'), 30_000);
      child.on('exit', (c) => {
        clearTimeout(t);
        resolve(c);
      });
    });
    pids.delete(`second-${child.pid}`);
    forceKill(child.pid);
    return code;
  };
  {
    await watchFocus(app, 'dock.html');
    const n0 = (await windowsInfo(app)).windows.length;
    const code = await secondInstance();
    const focused = await reached(async () => (await focusCalls(app)) > 0, 'dock focused by the second instance', 5_000);
    check('a second instance exits at once (single-instance lock) and the first focuses its dock (system mode)', code === 0 && !!focused && (await windowsInfo(app)).windows.length === n0, JSON.stringify({ code, focusCalls: await focusCalls(app) }));
    // the dock (and its modal child) destroyed from main: no window to act from is left (auras and sessions remain)
    const dockId = byUrl(await windowsInfo(app), 'dock.html')[0]?.id;
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('dock.html')).destroy());
    await waitFor(async () => byUrl(await windowsInfo(app), 'dock.html').length === 0, 'dock gone');
    const rows0 = modeRows().length;
    const code2 = await secondInstance();
    const reopened = await reached(async () => {
      const i = await windowsInfo(app);
      const d = byUrl(i, 'dock.html')[0];
      return d && d.id !== dockId && d.visible && byUrl(i, 'dialogs.html').length === 1 && byUrl(i, 'aura.html').length === i.displays.length && byUrl(i, sessionUrl(id3)).length === 1;
    }, 'system windows reopened', 20_000);
    check('with the dock gone, a second instance reopens the system windows (dock, dialogs, auras, the live session window)', code2 === 0 && !!reopened, JSON.stringify({ code: code2, windows: (await windowsInfo(app)).windows.map((w) => w.url.replace(/^.*\//, '')) }));
    check('…in the same process, the shortcut still registered, the mode not re-audited', (await sameProcess()) && (await shortcutRegistered(app)) === true && modeRows().length === rows0);
    dockPage = await waitPage(app, 'dock.html');
    await dockPage.waitForSelector('[data-ui="dock-bar"]');
  }

  // ---- 8. back to the canvas ----
  const live = (await request(dockPage, { type: 'list_sessions' })).result.filter((s) => s.status === 'running').map((s) => s.id);
  await fromMenu(dockPage, 'Canvas');
  const canvas2 = await waitPage(app, 'index.html');
  await canvas2.waitForSelector('.jc-canvas');
  await waitFor(async () => {
    const i = await windowsInfo(app);
    return byUrl(i, 'dock.html').length === 0 && byUrl(i, 'aura.html').length === 0 && byUrl(i, 'dialogs.html').length === 0 && byUrl(i, 'session.html').length === 0;
  }, 'system windows gone');
  check('"Canvas": no dock, aura, dialogs or session window is left, in the same process', await sameProcess());
  check('the canvas window again is not alwaysOnTop', byUrl(await windowsInfo(app), 'index.html').every((w) => !w.top));
  check('the global shortcut is unregistered', (await shortcutRegistered(app)) === false);
  check('appearance.json saved {mode:"canvas"}', appearanceIs('canvas'));
  await canvas2.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 60_000 });
  {
    const after = await request(canvas2, { type: 'list_sessions' });
    check('no stop_session on a switch: every session running before is still running', live.length === 2 && after.ok && live.every((id) => after.result.some((s) => s.id === id && s.status === 'running')), JSON.stringify({ live: live.length }));
  }
  check('the canvas shows every worker session as a window (the two live ones and the stopped one, until closed)', !!(await reached(async () => (await canvas2.locator('[data-window]').count()) === 3, 'canvas windows', 20_000)), String(await canvas2.locator('[data-window]').count()));
  await canvas2.screenshot({ path: path.join(shots, '3e-canvas-back.png') });
  check('audit: one desktop_appearance_mode row per switch so far (system, canvas), {mode} only', !!(await reached(() => modeRows().map((r) => r.d?.mode).join(',') === 'system,canvas', 'canvas audited', 10_000)) && modeRows().every((r) => same(Object.keys(r.d ?? {}), ['mode'])), JSON.stringify(modeRows().map((r) => r.detail)));

  // ---- 9. a system-mode open that fails falls back to the canvas mode ----
  {
    const rows0 = modeRows().length;
    // the manager's first display lookup throws once (Electron's screen object, patched from the test)
    await app.evaluate(({ screen }) => {
      const orig = screen.getAllDisplays;
      globalThis.__e2eGetAll = orig.bind(screen);
      globalThis.__e2eThrown = 0;
      screen.getAllDisplays = function (...a) {
        if (globalThis.__e2eThrown === 0) {
          globalThis.__e2eThrown = 1;
          throw new Error('e2e: forced display failure');
        }
        return orig.apply(this, a);
      };
    });
    const oldCanvasId = byUrl(await windowsInfo(app), 'index.html')[0]?.id;
    await sendRaw(canvas2, { type: 'mode_set', mode: 'system' });
    const fellBack = await reached(async () => {
      if ((await app.evaluate(() => globalThis.__e2eThrown)) !== 1) return false;
      const i = await windowsInfo(app);
      const c = byUrl(i, 'index.html')[0];
      const none = ['dock.html', 'aura.html', 'dialogs.html', 'session.html'].every((p) => byUrl(i, p).length === 0);
      return c && c.id !== oldCanvasId && none ? c : false;
    }, 'canvas fallback', 20_000);
    // restored by assignment (the screen object may be a proxy that ignores `delete`)
    await app.evaluate(({ screen }) => {
      screen.getAllDisplays = globalThis.__e2eGetAll;
      globalThis.__e2eGetAll = undefined;
    });
    check('a system-mode open that fails: the canvas mode opens instead (a new canvas window; no dock, aura, dialogs or session window), the app alive', !!fellBack && (await sameProcess()));
    check('…appearance.json reads {mode:"canvas"}, the shortcut not registered', appearanceIs('canvas') && (await shortcutRegistered(app)) === false, JSON.stringify(readJson(appearanceFile)));
    check('…audited as it happened: system, then canvas', !!(await reached(() => modeRows().slice(rows0).map((r) => r.d?.mode).join(',') === 'system,canvas', 'fallback audited', 10_000)), JSON.stringify(modeRows().slice(rows0).map((r) => r.detail)));
  }

  // ---- 10. the daemon killed: a switch made while it is down is audited once it is back ----
  {
    const canvas3 = await waitPage(app, 'index.html');
    await canvas3.waitForSelector('.jc-canvas');
    const rows0 = modeRows().length;
    const oldDaemon = readJson(runtime)?.pid;
    forceKill(oldDaemon);
    const down = await reached(async () => !alive(oldDaemon) && (await canvas3.locator('[data-ui="conn"]').count()) === 1, 'daemon down', 20_000);
    check('(control) the daemon is down (killed), the canvas shows the connection overlay', !!down);
    // a dead pid is never killed again at the end (PID reuse could make taskkill hit an unrelated process)
    if (down) pids.delete('jarbasd');
    await sendRaw(canvas3, { type: 'mode_set', mode: 'system' });
    dockPage = await waitPage(app, 'dock.html');
    await dockPage.waitForSelector('[data-ui="dock-bar"]');
    const pending = modeRows().length === rows0 && appearanceIs('system');
    check('switched while the daemon is down: saved, the audit row not written yet (queued)', pending && (await dockPage.locator('.jk-pill').count()) === 0, JSON.stringify({ rows: modeRows().length - rows0 }));
    const back = await reached(async () => (await dockPage.locator('.jk-pill').count()) === 1, 'daemon back', 90_000);
    const daemonNow = readJson(runtime)?.pid;
    if (daemonNow) pids.set('jarbasd-2', daemonNow);
    const replayed = await reached(() => modeRows().length === rows0 + 1 && modeRows().at(-1).d?.mode === 'system', 'replayed audit', 20_000);
    await sleep(1500);
    check('…once the daemon is back, the queued switch is audited exactly once (system)', !!back && !!replayed && modeRows().length === rows0 + 1, JSON.stringify(modeRows().slice(rows0).map((r) => r.detail)));
    check('…in the same process, the system windows and the shortcut there', (await sameProcess()) && byUrl(await windowsInfo(app), 'dock.html').length === 1 && (await shortcutRegistered(app)) === true);
    const leaky = auditRows().filter((r) => r.action.startsWith('desktop_') && /front build|api server|shell do Jarbas|session\.html|dock\.html|index\.html/i.test(r.detail));
    check('no window title or page URL reached the desktop audit rows', leaky.length === 0, JSON.stringify(leaky.map((r) => r.action)));
  }

  // ---- 11. quit: the before-quit cleanup ----
  await app.evaluate(
    ({ app: a, BrowserWindow, globalShortcut }, { file, shortcut }) => {
      const nodeFs = process.getBuiltinModule('node:fs');
      const orig = a.exit.bind(a);
      a.exit = (code) => {
        try {
          const left = BrowserWindow.getAllWindows()
            .filter((w) => !w.isDestroyed())
            .map((w) => (w.webContents.isDestroyed() ? 'destroyed-contents' : w.webContents.getURL()));
          nodeFs.writeFileSync(file, JSON.stringify({ code, shortcut: globalShortcut.isRegistered(shortcut), left }));
        } catch (e) {
          nodeFs.writeFileSync(file, JSON.stringify({ error: String(e) }));
        }
        return orig(code);
      };
    },
    { file: quitFile, shortcut: SHORTCUT },
  );
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  try {
    const last = app?.windows().find((p) => p.url().includes('dock.html')) ?? app?.windows().find((p) => p.url().includes('index.html'));
    if (last) await last.screenshot({ path: path.join(shots, '3e-error.png') });
  } catch {
    /* best effort */
  }
} finally {
  // the child process handle before close (Playwright's app.process() is gone once the app is closed)
  const proc = app?.process();
  await app?.close().catch(() => {});
  if (proc && proc.exitCode === null) await new Promise((r) => (proc.once('exit', r), setTimeout(r, 15_000)));
  if (!exitCode) {
    const snap = readJson(quitFile);
    // only the Jarbas windows the WindowManager owns are judged: the hidden audio window (audio.html, Plan 3B) is
    // AudioWindow's, closed by audioWin.close() right before app.exit and again in will-quit — it may still be
    // tearing down when the snapshot is taken, and app.exit destroys it anyway
    check('before quit: no global shortcut left, no Jarbas window alive (dock, aura, dialogs, session, canvas)', !!snap && snap.shortcut === false && !snap.left.some((u) => /(dock|aura|dialogs|session|index)\.html/.test(u)), JSON.stringify(snap));
    check('a clean exit: app.exit(0), process exit code 0', snap?.code === 0 && proc?.exitCode === 0, JSON.stringify({ code: snap?.code, exit: proc?.exitCode }));
  }
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
  check('daemon exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  check('no tracked process left (electron, jarbasd, second instances)', !!dead, [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`).join(','));
  for (const [, p] of pids) forceKill(p);
}

// ------------------------------------------------------------------ part 2: system mode + pairing
if (!exitCode) {
  const dataDir2 = path.join(tmp, 'data2');
  seedVoiceSetupDone(dataDir2);
  fs.writeFileSync(path.join(dataDir2, 'desktop', 'appearance.json'), `${JSON.stringify({ mode: 'system' })}\n`);
  const daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.join(repoRoot, 'apps/jarbasd/src/main.ts'), '--exit-on-stdin-close', '--data-dir', dataDir2], {
    cwd: repoRoot,
    // the scripted brain and the fake agents: the real claude/codex are never probed
    env: { ...baseEnv, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_AGENTS: 'fake' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // The ready line carries the control credential: it is only detected, never printed.
  const ready = new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: daemon.stdout });
    rl.on('line', (l) => {
      if (/"ready"|ready/.test(l)) resolve(true);
    });
    daemon.on('exit', (c) => reject(new Error(`external daemon exited ${c}`)));
    setTimeout(() => reject(new Error('external daemon not ready')), 60_000);
  });
  daemon.stderr.resume();
  let app2;
  try {
    await ready;
    log('external daemon ready');
    app2 = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir2], cwd: repoRoot, env: { ...baseEnv, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HOME: home } });
    pids.set('electron-2', app2.process().pid);
    await waitPage(app2, 'dock.html');
    // the system windows are created one after the other at startup: wait until all of them exist before judging
    const info = (await reached(async () => {
      const i = await windowsInfo(app2);
      return byUrl(i, 'dock.html').length === 1 && byUrl(i, 'aura.html').length === i.displays.length && byUrl(i, 'dialogs.html').length === 1 ? i : false;
    }, 'system windows at startup', 15_000)) || (await windowsInfo(app2));
    check('appearance.json {mode:"system"}: the app starts in system mode (dock, auras, dialogs; no canvas window)', byUrl(info, 'dock.html').length === 1 && byUrl(info, 'index.html').length === 0 && byUrl(info, 'aura.html').length === info.displays.length && byUrl(info, 'dialogs.html').length === 1, JSON.stringify(info.windows.map((w) => w.url.replace(/^.*\//, ''))));
    check('the global shortcut is registered from the start', (await shortcutRegistered(app2)) === true);
    const dialogs2 = await waitPage(app2, 'dialogs.html');
    const dlg2 = dialogs2.locator('[role="dialog"][aria-modal="true"]');
    const shown2 = async () => byUrl(await windowsInfo(app2), 'dialogs.html')[0]?.visible === true;
    const pairing = await reached(async () => (await shown2()) && (await dlg2.locator('h2').innerText().catch(() => '')) === 'Parear com o Jarbas', 'pairing dialog', 60_000);
    check('a daemon we did not start: the pairing dialog shows in the dialogs window', !!pairing);
    await dialogs2.screenshot({ path: path.join(shots, '3e-pairing.png') });
    await closeWindow(app2, 'dialogs.html');
    await sleep(1500);
    check('the X on the dialogs window over the pairing: the pairing stays on screen (window visible, dialog there)', (await shown2()) && (await dlg2.locator('h2').innerText().catch(() => '')) === 'Parear com o Jarbas');
    await dialogs2.keyboard.press('Escape');
    await sleep(500);
    check('Esc does not dismiss the pairing either', (await shown2()) && (await dlg2.count()) === 1);
  } catch (e) {
    exitCode = 1;
    log('ERROR', e instanceof Error ? e.stack : e);
  } finally {
    await app2?.close().catch(() => {});
    daemon.stdin.end();
    await waitFor(async () => daemon.exitCode !== null, 'external daemon exit', 15_000).catch(() => daemon.kill());
    const dead = await reached(async () => !alive(pids.get('electron-2') ?? 0) && daemon.exitCode !== null, 'part 2 processes exit', 15_000);
    check('part 2: the app and the external daemon exited', !!dead);
    forceKill(pids.get('electron-2') ?? 0);
  }
}

const failed = results.filter((r) => !r.ok);
log(`run took ${Math.round((Date.now() - t0) / 1000)} s`);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
} catch (e) {
  log('could not remove the temp dir', tmp, e instanceof Error ? e.message : e);
}
process.exit(failed.length > 0 || exitCode ? 1 : 0);
