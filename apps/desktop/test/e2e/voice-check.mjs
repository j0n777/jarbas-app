// End-to-end check of Plan 3B (voice), spec §9, with fake engines, injected audio and the scripted brain.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/voice-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir (never the real %APPDATA%), with
// JARBAS_TEST_BRAIN=scripted (no model, no cost) and JARBAS_TEST_VOICE=fake: whisper-cli and piper are the fixture
// scripts (the transcript comes from <dataDir>/voice/run/fake-transcript.txt, the lines Piper spoke are counted in
// <dataDir>/voice/run/fake-piper-lines.txt), and synthetic audio (two claps + a Piper phrase, phrase-sample.wav) is
// injected into the hidden audio window through main's TEST ONLY hook (Playwright's app.evaluate). No real microphone,
// no `claude`. What the test observes in main (a counting listener on the audio channel, the folder picker stub) is set
// up from the test through app.evaluate; nothing in the app's code changes. Needs a display; not part of `pnpm test`.
//
// Scenario: the voice is turned on in the "Voz" dialog → the island mic reads "vigiando" → two claps → reactor
// "ouvindo" → a phrase → caption in two stages (grey provisional, white final) → brain_say {origin:'voice'} → the
// scripted answer is spoken (fake Piper lines, the audio window reports playback) → a non-risk request confirmed by a
// spoken "confirmo N" (positive control) → a destructive request: spoken "confirmo N destrutivo" refused locally,
// spoken "confirmo N" refused by the daemon, the folder stays → a long typed answer spoken ("falando"), claps stop it
// (barge-in) and "parar" is a local command → mute stops the capture → the daemon audit and the history hold no text.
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
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-voice-shots'));
fs.mkdirSync(shots, { recursive: true });

const PHRASE = 'abre uma sessão do Claude no infra';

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

// ---- synthetic audio (16 kHz floats), same shapes as packages/voice/test/signals.ts ----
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
const SR = 16_000;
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
function readWav(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.toString('latin1', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(24), SR, 'phrase-sample.wav must be 16 kHz');
  assert.equal(b.readUInt16LE(34), 16, 'phrase-sample.wav must be 16-bit');
  let o = 12;
  while (o + 8 <= b.length) {
    const id = b.toString('latin1', o, o + 4);
    const size = b.readUInt32LE(o + 4);
    if (id === 'data') return Float32Array.from({ length: size / 2 }, (_, i) => b.readInt16LE(o + 8 + i * 2) / 32768);
    o += 8 + size + (size % 2);
  }
  throw new Error('no data chunk');
}
/** "abre uma sessão do Claude no infra" spoken by Piper (Task 12's fixture); the fake whisper decides the words. */
const phrase = readWav(path.join(appDir, 'test', 'fixtures', 'voice', 'phrase-sample.wav'));
const claps = (lead = 700) => concat(silence(lead), clap(3), silence(260), clap(4), silence(1200));
/** Two claps, then the phrase, then quiet (the phrase closes 1200 ms — a short one — or 800 ms after the voice stops). */
const turnAudio = (lead) => concat(claps(lead), phrase, silence(1500));
/** Only the phrase: for a follow-up window that is already listening (or, without a wake, for nothing at all). */
const phraseAudio = () => concat(silence(300), phrase, silence(1500));

// the temporary dir only after the fixture is known good (a bad fixture leaks nothing)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
// this suite looks at the CSS orb (jd-reactor): "Efeitos 3D" off; core3d-check.mjs covers the WebGL core
seedEffects3d(dataDir, 'desligado');
const voiceDir = path.join(dataDir, 'voice');
const markers = path.join(voiceDir, 'run');
const projectDir = path.join(tmp, 'proj');
const victim = path.join(projectDir, 'x');
fs.mkdirSync(victim, { recursive: true });
fs.writeFileSync(path.join(victim, 'a.txt'), 'não apague\n');
const runtime = path.join(dataDir, 'run', 'daemon.json');
// absolute and quoted: the destructive command can only ever target this test's own <tmp>/proj/x (and it is refused)
const DELETE = win32 ? `Remove-Item -Recurse -Force "${victim}"` : `rm -rf "${victim}"`;
/** The parent's environment without any JARBAS_* (only the two test switches below reach the app). */
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('JARBAS_')));

const pids = new Map(); // label -> pid
let launches = 0;
async function launch() {
  const a = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dataDir],
    cwd: repoRoot,
    // plus JARBAS_TEST_HUD (e2e only, set by run-all): plan the HUD as on one display, so a second monitor opens no second window
    env: { ...baseEnv, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', ...(process.env.JARBAS_TEST_HUD ? { JARBAS_TEST_HUD: process.env.JARBAS_TEST_HUD } : {}) },
  });
  pids.set(`electron-${++launches}`, a.process().pid);
  return a;
}
async function connected(page) {
  await page.waitForSelector('.jc-canvas');
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: Number(process.env.JARBAS_E2E_CONNECT_MS ?? 60_000) });
  try {
    pids.set(`jarbasd-${launches}`, JSON.parse(fs.readFileSync(runtime, 'utf8')).pid);
  } catch {
    /* tracked best effort */
  }
}
/** A daemon request through the renderer's own channel (answers come back as `response`). */
const request = (page, req) =>
  page.evaluate(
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
/** The folder picker (main) stubbed to `dir`, picked through the renderer's channel, then registered. */
async function registerProject(app, page, dir) {
  await app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
  }, dir);
  await page.evaluate(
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
  return request(page, { type: 'register_project', root: dir, name: 'e2e' });
}

// ---- main-process observation (TEST ONLY hook + a counting listener on the audio channel) ----
const voiceState = (app) => app.evaluate(() => globalThis.__jarbasVoiceTest?.state());
const phase = async (app) => (await voiceState(app))?.phase;
const inject = (app, samples) => app.evaluate((_e, s) => globalThis.__jarbasVoiceTest.inject(s), Array.from(samples));
/** Counts what the hidden window sends main (pcm frames, wakes, playback starts): observation only, nothing is changed. */
const watchAudio = (app) =>
  app.evaluate(({ ipcMain }) => {
    const c = { pcm: 0, wake: 0, playing: 0, ready: 0 };
    /** Wakes and playback edges in arrival order (bounded). */
    const events = [];
    globalThis.__e2eAudio = c;
    globalThis.__e2eAudioLog = events;
    ipcMain.on('jarbas:audio:a2m', (_e, m) => {
      if (m?.type === 'pcm') c.pcm++;
      else if (m?.type === 'wake') c.wake++;
      else if (m?.type === 'ready') c.ready++;
      else if (m?.type === 'playback' && m.idle === false) c.playing++;
      if (m?.type === 'wake' || m?.type === 'playback') {
        if (events.length >= 5000) events.shift();
        events.push({ type: m.type, idle: m.idle, at: Date.now() });
      }
    });
  });
const audioCounts = (app) => app.evaluate(() => ({ ...globalThis.__e2eAudio }));
const audioLog = (app) => app.evaluate(() => [...globalThis.__e2eAudioLog]);
const transcript = (text) => {
  fs.mkdirSync(markers, { recursive: true });
  fs.writeFileSync(path.join(markers, 'fake-transcript.txt'), text);
};
const spokenLines = () => {
  try {
    return fs.readFileSync(path.join(markers, 'fake-piper-lines.txt'), 'utf8').trim().split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
};
/** The daemon's audit rows (append-only table in jarbas.db), read-only from this process. */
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
const rowsOf = (action) => auditRows().filter((r) => r.action === action);

// ---- renderer observation ----
const panel = (page) => page.locator('.jd-panel');
async function openPanel(page) {
  if ((await panel(page).count()) === 0) {
    await page.keyboard.press('Control+j');
    await waitFor(async () => (await panel(page).count()) === 1, 'conversation panel');
  }
}
const panelText = (page) => panel(page).innerText().catch(() => '');
const userLines = (page) => panel(page).locator('.jd-msg.me').allInnerTexts().catch(() => []);
const shot = (page, name) => page.screenshot({ path: path.join(shots, name) });
const dialog = (page) => page.locator('[role="dialog"][aria-modal="true"]');
/**
 * A button of the island. The compact island opens on hover and the buttons move when it does, so the pointer is put on
 * the island first and the click waits for it to be expanded (a click planned on the compact layout lands elsewhere).
 */
async function clickIslandButton(page, name) {
  await page.locator('[data-ui="island"]').hover();
  await waitFor(async () => (await page.locator('[data-ui="island"].is-expanded').count()) === 1, 'island expanded');
  await page.getByRole('button', { name }).click();
}
/** Every reactor state and caption stage the page shows, as it shows it (a MutationObserver: short phases are kept). */
const watchPage = (page) =>
  page.evaluate(() => {
    const seen = { reactor: [], cap: [] };
    window.__e2eSeen = seen;
    const rec = () => {
      const r = document.querySelector('.jd-reactor')?.getAttribute('data-state');
      if (r && seen.reactor.at(-1)?.state !== r) seen.reactor.push({ state: r, at: Date.now() });
      for (const cls of ['jd-cap-partial', 'jd-cap-final']) {
        const el = document.querySelector(`.${cls}`);
        if (!el) continue;
        const text = el.textContent ?? '';
        const last = seen.cap.findLast((x) => x.cls === cls);
        if (!last || last.text !== text) seen.cap.push({ cls, text, color: getComputedStyle(el).color, at: Date.now() });
      }
    };
    new MutationObserver(rec).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    rec();
  });
const seen = (page) => page.evaluate(() => window.__e2eSeen);
const sawReactor = async (page, state, since) => (await seen(page)).reactor.some((x) => x.state === state && x.at >= since);
/** The voice is idle: no turn, no transcription, no speech (a follow-up window closes by itself after 8 s). */
const settled = (app, timeoutMs = 25_000) => reached(async () => ['sleeping', 'thinking'].includes(await phase(app)), 'voice settled', timeoutMs);
const asleep = (app, timeoutMs = 25_000) => reached(async () => (await phase(app)) === 'sleeping', 'voice asleep', timeoutMs);
const pendingRequests = async (page) => {
  const r = await request(page, { type: 'list_brain_requests' });
  return r.ok ? r.result : [];
};

let app;
let exitCode = 0;
const t0 = Date.now();
try {
  app = await launch();
  const page = await canvasWindow(app);
  await connected(page);
  log('connected');
  await watchAudio(app);
  await watchPage(page);
  check('the TEST ONLY voice hook is installed (fake gate on a temporary data dir)', (await voiceState(app)) !== undefined);

  // ---- 1. isolation; the voice turned on in the "Voz" dialog; the island mic reads "vigiando" ----
  {
    const main = await page.evaluate(() =>
      navigator.mediaDevices.getUserMedia({ audio: true }).then(
        (s) => {
          for (const t of s.getTracks()) t.stop();
          return 'granted';
        },
        (e) => e.name,
      ),
    );
    check('the main window never gets the microphone', main !== 'granted', main);
    check('the voice starts off (prefs seeded with the voice off and setupDone)', (await voiceState(app))?.enabled === false && (await voiceState(app))?.mic === 'off');
    await page.getByRole('button', { name: 'Abrir voz' }).click();
    await waitFor(async () => (await dialog(page).locator('h2').innerText().catch(() => '')) === 'Voz', 'voice dialog');
    const voiceToggle = dialog(page).getByRole('checkbox', { name: 'Voz ligada' });
    await voiceToggle.click();
    await waitFor(async () => (await voiceToggle.isChecked().catch(() => false)) || (await voiceState(app))?.enabled === true, '"Voz ligada" checked');
    const on = await reached(async () => {
      const s = await voiceState(app);
      return s?.enabled && s.phase === 'sleeping' && s.mic === 'watching' && (await audioCounts(app)).ready > 0;
    }, 'voice on, window ready', 20_000);
    const s = await voiceState(app);
    check('"Voz ligada" in the dialog turns the voice on: watching, fake engines ready, audio window ready', !!on && s?.engines.whisper === 'ready' && s?.engines.piper === 'ready', JSON.stringify({ phase: s?.phase, mic: s?.mic, engines: s?.engines }));
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'desktop', 'voice-settings.json'), 'utf8'));
    check('the setting is saved in the profile (<dataDir>/desktop/voice-settings.json)', saved.enabled === true);
    await shot(page, '3b-dialog-on.png');
    await page.keyboard.press('Escape');
    await waitFor(async () => (await dialog(page).count()) === 0, 'voice dialog closed');
    const mic = await reached(async () => (await page.locator('[data-ui="mic"]').getAttribute('data-mic')) === 'watching', 'island mic watching', 10_000);
    const label = await page.locator('[data-ui="mic"]').getAttribute('aria-label');
    check('the island shows the mic as "vigiando"', !!mic && /vigiando/i.test(label ?? ''), String(label));
    const c = await audioCounts(app);
    check('no PCM leaves the audio window outside a turn', c.pcm === 0, JSON.stringify(c));
    await shot(page, '3b-watching.png');
  }

  // ---- 2. two claps + a phrase: listening, two-stage caption, origin voice, spoken answer, follow-up ----
  {
    transcript(PHRASE);
    const since = Date.now();
    const before = { lines: spokenLines(), audio: await audioCounts(app) };
    await inject(app, turnAudio());
    const listening = await reached(() => sawReactor(page, 'listening', since), 'reactor listening', 10_000);
    check('two claps: the reactor goes "ouvindo"', !!listening);
    check('the audio window reported the clap wake', (await audioCounts(app)).wake > before.audio.wake);
    await shot(page, '3b-listening.png');
    const pcm = await reached(async () => (await audioCounts(app)).pcm > before.audio.pcm, 'turn pcm', 10_000);
    check('during the turn the PCM frames flow to main (positive control for mute)', !!pcm, `${(await audioCounts(app)).pcm} frames`);
    const partialText = PHRASE.split(' ').slice(0, Math.ceil(PHRASE.split(' ').length / 2)).join(' ');
    const partial = await reached(async () => (await seen(page)).cap.find((x) => x.cls === 'jd-cap-partial' && x.at >= since && x.text === partialText), 'grey partial', 15_000);
    check('provisional caption (tiny pass) in grey', !!partial && partial.color === 'rgb(111, 138, 163)', JSON.stringify(partial));
    const final = await reached(async () => (await seen(page)).cap.find((x) => x.cls === 'jd-cap-final' && x.at >= since && x.text === PHRASE), 'white final', 20_000);
    check('final caption (configured model) in white', !!final && final.color === 'rgb(255, 255, 255)', JSON.stringify(final));
    await openPanel(page);
    const userLine = await reached(async () => (await panel(page).locator('.jd-msg.me', { has: page.locator('[data-origin="voice"]') }).allInnerTexts()).some((t) => t.includes(PHRASE)), 'user line', 15_000);
    check('the final transcript is in the conversation with the voice glyph', !!userLine);
    const answered = await reached(async () => (await panelText(page)).includes(`ok: ${PHRASE}`), 'scripted answer', 20_000);
    check('the scripted brain answered the spoken text (brain_say)', !!answered);
    const spoken = await reached(async () => spokenLines() > before.lines && (await audioCounts(app)).playing > before.audio.playing, 'answer spoken', 15_000);
    check('the answer was spoken (fake Piper got the line; the audio window played its PCM)', !!spoken, `${spokenLines() - before.lines} line(s), ${(await audioCounts(app)).playing - before.audio.playing} playback start(s)`);
    check('…with the reactor "falando"', await sawReactor(page, 'speaking', since));
    await shot(page, '3b-answered.png');
    const followUp = await reached(async () => (await phase(app)) === 'listening', 'follow-up window', 15_000);
    check('after speaking, the follow-up window opens (listening without a wake)', !!followUp);
    check('…and closes by itself in silence', !!(await asleep(app, 20_000)));
    // the same phrase with no wake (the turn above is the positive control): nothing leaves the window, no turn opens
    {
      const wakeRows = rowsOf('voice_wake').length;
      const c0 = await audioCounts(app);
      transcript(PHRASE);
      await inject(app, phraseAudio());
      await sleep(6000);
      const c1 = await audioCounts(app);
      const ph = await phase(app);
      check(
        'outside a turn (no wake): the phrase sends no PCM, opens no turn, wakes nothing',
        c1.pcm === c0.pcm && c1.wake === c0.wake && rowsOf('voice_wake').length === wakeRows && ph === 'sleeping',
        JSON.stringify({ pcm: [c0.pcm, c1.pcm], wake: [c0.wake, c1.wake], phase: ph }),
      );
    }
    const turns = rowsOf('voice_turn');
    check('the daemon audited the turn by its length only (voice_turn)', turns.some((r) => r.d?.chars === PHRASE.length && typeof r.d?.ms === 'number'), JSON.stringify(turns.map((r) => r.d)));
  }

  // ---- 3. requests: a spoken "confirmo N" applies a non-risk one; a destructive one is never confirmed by voice ----
  let destructive;
  {
    const reg = await registerProject(app, page, projectDir);
    check('project registered', reg.ok === true, JSON.stringify(reg.error ?? ''));
    // positive control: a request without risk, confirmed by voice
    transcript(`no shell: echo ok @ ${projectDir}`);
    let lines = spokenLines();
    await inject(app, turnAudio());
    const first = await reached(async () => (await pendingRequests(page))[0], 'first request', 30_000);
    check('the scripted brain asks for a request without risk', !!first && first.risk === undefined, JSON.stringify(first ? { number: first.number, action: first.action?.kind ?? first.action, risk: first.risk } : null));
    check('the request was announced by voice', !!(await reached(async () => spokenLines() > lines, 'announced', 15_000)));
    await settled(app);
    const confirmsBefore = rowsOf('typed_confirmation').length;
    transcript(`confirmo ${first.number}`);
    await inject(app, turnAudio());
    const applied = await reached(async () => !(await pendingRequests(page)).some((r) => r.id === first.id), 'request applied', 20_000);
    const row = rowsOf('typed_confirmation').slice(confirmsBefore).find((r) => r.d?.id === first.number);
    check('spoken "confirmo N" applies a request without risk (positive control)', !!applied && row?.d?.origin === 'voice' && row.d.applied === true && row.d.approve === true, JSON.stringify(row?.d));
    const via = rowsOf('brain_confirm_resolved').find((r) => r.d?.number === first.number);
    check('…resolved via voice (brain_confirm_resolved)', via?.d?.via === 'voice', JSON.stringify(via?.d));
    // the rest of that turn (if the shell asks again) is answered like a click
    await reached(async () => {
      for (const r of await pendingRequests(page)) if (r.risk === undefined) await request(page, { type: 'brain_confirm', requestId: r.id, approve: true });
      return (await panelText(page)).includes('shell: texto enviado');
    }, 'safe command sent', 30_000);
    check('the safe command was sent to the shell', (await panelText(page)).includes('shell: texto enviado'));
    await asleep(app);

    // the destructive request
    transcript(`no shell: ${DELETE} @ ${projectDir}`);
    lines = spokenLines();
    await inject(app, turnAudio());
    destructive = await reached(async () => (await pendingRequests(page)).find((r) => r.risk?.kind === 'destructive'), 'destructive request', 30_000);
    check('the scripted brain asks for the destructive command', !!destructive, JSON.stringify(destructive?.risk ?? null));
    check('the destructive request was announced by voice', !!(await reached(async () => spokenLines() > lines, 'announced', 15_000)));
    await settled(app);
    const rowsBefore = auditRows().length;
    const localBefore = rowsOf('voice_local_command').filter((r) => r.d?.command === 'confirm_refused').length;
    lines = spokenLines();
    transcript(`confirmo ${destructive.number} destrutivo`);
    await inject(app, turnAudio());
    const refusedLocally = await reached(async () => rowsOf('voice_local_command').filter((r) => r.d?.command === 'confirm_refused').length > localBefore, 'confirm_refused', 20_000);
    check('spoken "confirmo N destrutivo" is refused before the daemon (confirm_refused audited)', !!refusedLocally);
    check('…with a spoken notice', !!(await reached(async () => spokenLines() > lines, 'refusal spoken', 15_000)));
    check(
      '…and never sent: no typed_confirmation row for it',
      !auditRows()
        .slice(rowsBefore)
        .some((r) => r.action === 'typed_confirmation'),
    );
    await shot(page, '3b-refused-local.png');
    // the follow-up window of that notice: the short form, spoken without a wake
    const follow = await reached(async () => (await phase(app)) === 'listening', 'follow-up after the notice', 20_000);
    check('the notice opens the follow-up window', !!follow);
    transcript(`confirmo ${destructive.number}`);
    lines = spokenLines();
    const confirmsBefore2 = rowsOf('typed_confirmation').length;
    await inject(app, phraseAudio());
    const notice = `o pedido #${destructive.number} precisa do clique no botão Confirmar do cartão`;
    const refused = await reached(async () => (await panelText(page)).includes(notice), 'daemon refusal notice', 20_000);
    check('spoken "confirmo N" on the destructive request is refused by the daemon with the notice', !!refused);
    const row2 = rowsOf('typed_confirmation').slice(confirmsBefore2).find((r) => r.d?.id === destructive.number);
    check('…audited with origin voice, not applied', row2?.d?.origin === 'voice' && row2.d.applied === false, JSON.stringify(row2?.d));
    check('…and the notice is spoken', !!(await reached(async () => spokenLines() > lines, 'notice spoken', 15_000)));
    const still = await pendingRequests(page);
    check('the destructive request is still pending (nothing applied)', still.some((r) => r.id === destructive.id));
    check('the folder is still there', fs.existsSync(path.join(victim, 'a.txt')));
    await shot(page, '3b-refused.png');
    const declined = await request(page, { type: 'brain_confirm', requestId: destructive.id, approve: false });
    const none = await reached(async () => (await pendingRequests(page)).length === 0, 'declined', 10_000);
    check('declined by click: no request pending any more', declined.ok === true && !!none, JSON.stringify(declined.error ?? ''));
    await asleep(app);
    check('after declining by click, the folder is still there', fs.existsSync(path.join(victim, 'a.txt')));
  }

  // ---- 4. a long typed answer is spoken; claps stop it (barge-in); "parar" is a local command ----
  {
    // long sentences: the fake Piper makes 100 samples (4.5 ms) of audio per character, so each line plays longer than
    // it takes to synthesize the next one and the playback never goes idle between sentences
    // (~68 characters ≈ 0.3 s of audio per line, against ~0.2 s to synthesize one; 8 lines fit in the 600 characters)
    const long = Array.from({ length: 14 }, (_, i) => `esta é a frase ${i + 1} da resposta longa que o Jarbas vai ler bem devagar.`).join(' ');
    // what would be spoken without an interruption: speech is cut at 600 characters, at a sentence end
    // (normalizeForSpeech, SPEAK_MAX); every sentence here ends with "." and has no other dot
    const full = [...`ok: ${long}`.slice(0, 600)].filter((ch) => ch === '.').length;
    const lines0 = spokenLines();
    transcript('parar');
    const pararBefore = rowsOf('voice_local_command').filter((r) => r.d?.command === 'parar').length;
    // armed in main before the answer exists: the claps go in the moment the phase turns "speaking" (no round trip)
    const armed = app.evaluate(async (_e, s) => {
      const hook = globalThis.__jarbasVoiceTest;
      const end = Date.now() + 20_000;
      while (hook.state().phase !== 'speaking') {
        if (Date.now() > end) return { injectAt: 0, phase: hook.state().phase };
        await new Promise((r) => setTimeout(r, 5));
      }
      const phase = hook.state().phase;
      const injectAt = Date.now();
      hook.inject(s);
      return { injectAt, phase };
    }, Array.from(turnAudio(50)));
    await openPanel(page);
    const input = page.locator('.jd-input');
    await input.fill(long);
    await input.press('Enter');
    const { injectAt, phase: atArm } = await armed;
    const atInject = spokenLines() - lines0;
    check('a typed answer is spoken ("falar respostas do teclado")', injectAt > 0, String(atArm));
    check('the voice was speaking right when the claps were injected', atArm === 'speaking', String(atArm));
    await shot(page, '3b-speaking.png');
    const interrupted = await reached(async () => (await phase(app)) === 'listening', 'barge-in', 8_000);
    const atBarge = spokenLines() - lines0;
    check('two claps during the speech open a turn (barge-in)', !!interrupted, `${atInject} → ${atBarge} sentence(s) handed to Piper of ${full}`);
    await shot(page, '3b-barge-in.png');
    {
      const ev = await audioLog(app);
      const wakeIdx = ev.findIndex((e) => e.type === 'wake' && e.at >= injectAt);
      const wake = ev[wakeIdx];
      const lastPlay = ev.slice(0, Math.max(wakeIdx, 0)).findLast((e) => e.type === 'playback');
      check('the audio window was playing the answer when the clap wake came', wakeIdx >= 0 && lastPlay?.idle === false, JSON.stringify({ wake, lastPlay }));
      const stopped = wake && ev.slice(wakeIdx + 1).find((e) => e.type === 'playback' && e.idle === true);
      check('…and the playback stopped within 500 ms of the wake', !!stopped && stopped.at - wake.at <= 500, stopped && wake ? `${stopped.at - wake.at} ms` : 'no idle after the wake');
      const r = await seen(page);
      const before = r.reactor.filter((x) => x.at < injectAt).at(-1)?.state;
      const after = r.reactor.filter((x) => x.at >= injectAt).map((x) => x.state);
      // the claps go in the instant main turns "speaking", so the page may still show "thinking" at injectAt
      const seq = [before, ...after];
      const sp = seq.indexOf('speaking');
      const li = sp < 0 ? -1 : seq.indexOf('listening', sp);
      check('the reactor went "falando" → "ouvindo" with no "pronto" in between', sp >= 0 && li > sp && !seq.slice(sp, li).includes('idle'), JSON.stringify({ before, after }));
    }
    const local = await reached(async () => rowsOf('voice_local_command').filter((r) => r.d?.command === 'parar').length > pararBefore, 'parar audited', 15_000);
    check('"parar" is a local command (voice_local_command audited)', !!local);
    await asleep(app);
    await sleep(1500);
    const total = spokenLines() - lines0;
    check('the speech stopped: the rest of the answer was never spoken', total <= atBarge + 1 && total < full - 2, `${total} of ${full} sentences`);
    check('"parar" never became a line of the conversation', !(await userLines(page)).some((t) => /parar/i.test(t)), JSON.stringify(await userLines(page)));
  }

  // ---- 5. mute stops the capture ----
  {
    await clickIslandButton(page, 'Silenciar microfone');
    const muted = await reached(async () => {
      const s = await voiceState(app);
      return s?.muted && s.mic === 'off' ? s : false;
    }, 'muted', 10_000);
    const mic = await page.locator('[data-ui="mic"]').getAttribute('aria-label');
    check('the island mute button mutes the voice (mic off)', !!muted && /mudo/i.test(mic ?? ''), String(mic));
    await shot(page, '3b-muted.png');
    await sleep(500);
    const before = { audio: await audioCounts(app), lines: spokenLines(), wakes: rowsOf('voice_wake').length };
    transcript(PHRASE);
    await inject(app, turnAudio());
    await sleep(7000);
    const after = { audio: await audioCounts(app), lines: spokenLines(), wakes: rowsOf('voice_wake').length, phase: await phase(app) };
    check('muted: the same claps + phrase open nothing (no wake, no turn)', after.audio.wake === before.audio.wake && after.wakes === before.wakes && after.phase !== 'listening', JSON.stringify({ before, after }));
    check('muted: no PCM leaves the audio window and nothing is spoken', after.audio.pcm === before.audio.pcm && after.lines === before.lines, JSON.stringify({ pcm: [before.audio.pcm, after.audio.pcm], lines: [before.lines, after.lines] }));
    // control: unmuted again, the same audio wakes it (mute was what stopped it). "parar" keeps the brain out of it.
    await clickIslandButton(page, 'Ativar microfone');
    const back = await reached(async () => {
      const s = await voiceState(app);
      return !s?.muted && s?.mic === 'watching';
    }, 'unmuted', 10_000);
    await sleep(1500); // the capture graph restarts
    transcript('parar');
    const w0 = (await audioCounts(app)).wake;
    await inject(app, turnAudio());
    const woke = await reached(async () => (await audioCounts(app)).wake > w0 && rowsOf('voice_wake').length > after.wakes, 'wake after unmute', 10_000);
    check('unmuted: the same claps wake it again (control)', !!back && !!woke);
    await asleep(app);
  }

  // ---- 6. the voice audit has no words; the history holds only the utterances ----
  {
    const rows = auditRows();
    const voice = rows.filter((r) => r.action.startsWith('voice_'));
    const has = (action, pred = () => true) => voice.some((r) => r.action === action && pred(r.d ?? {}));
    check(
      'voice audit (daemon): wake by clap, turn, spoken, local commands present',
      has('voice_wake', (d) => d.by === 'clap') && has('voice_turn') && has('voice_spoken') && has('voice_local_command', (d) => d.command === 'parar') && has('voice_local_command', (d) => d.command === 'confirm_refused'),
      `${voice.length} voice rows`,
    );
    // exact keys per voice event (the Task 5 table, apps/jarbasd/test/autonomy-security.test.ts) and their enums
    const VOICE_AUDIT_KEYS = {
      voice_wake: ['by'],
      // hotfix voz-turno: the turn diagnostics (enums and counts, never text)
      voice_turn: ['audioMs', 'chars', 'endReason', 'model', 'ms', 'outcome', 'partials', 'voiceMs', 'whisperMs'],
      voice_spoken: ['chars'],
      voice_engine: ['action', 'engine'],
      voice_local_command: ['command'],
      voice_event_dropped: [],
    };
    const count = (v) => Number.isInteger(v) && v >= 0;
    const VALUE = {
      by: (v) => ['word', 'clap'].includes(v),
      model: (v) => ['tiny', 'base', 'small', 'medium'].includes(v),
      command: (v) => ['parar', 'cancela', 'repete', 'confirm_refused', 'speech_dropped'].includes(v),
      engine: (v) => ['whisper', 'piper', 'wake'].includes(v),
      action: (v) => ['download', 'verify_failed', 'start', 'crash', 'gave_up', 'fallback'].includes(v),
      chars: count,
      ms: count,
      endReason: (v) => ['silence', 'max', 'idle'].includes(v),
      outcome: (v) => ['ok', 'empty', 'hallucination', 'timeout', 'error'].includes(v),
      voiceMs: count,
      audioMs: count,
      whisperMs: count,
      partials: count,
    };
    const badVoice = voice.filter((r) => {
      const keys = VOICE_AUDIT_KEYS[r.action];
      if (!keys || !r.d || typeof r.d !== 'object') return true;
      if (JSON.stringify(Object.keys(r.d).sort()) !== JSON.stringify(keys)) return true;
      return Object.entries(r.d).some(([k, v]) => !VALUE[k]?.(v));
    });
    check('every voice_* row has exactly its keys, with enum codes and non-negative counters', voice.length > 0 && badVoice.length === 0, JSON.stringify(badVoice.map((r) => `${r.action} ${r.detail}`)));
    const badConfirm = rows
      .filter((r) => r.action === 'typed_confirmation')
      .filter(
        (r) =>
          !r.d ||
          JSON.stringify(Object.keys(r.d).sort()) !== JSON.stringify(['applied', 'approve', 'destructive', 'id', 'kind', 'origin']) ||
          !['typed', 'voice'].includes(r.d.origin) ||
          !count(r.d.id) ||
          ![r.d.applied, r.d.approve, r.d.destructive].every((b) => typeof b === 'boolean'),
      );
    check('every typed_confirmation row has exactly applied, approve, destructive, id, kind, origin', badConfirm.length === 0, JSON.stringify(badConfirm.map((r) => r.detail)));
    // "parar" is not in the list: it is also the enum code of the local command ({command:'parar'}), checked above
    const words = ['abre', 'sessão', 'sessao', 'Claude', 'infra', 'destrutivo', 'confirmo', 'echo', 'Remove-Item', 'rm -rf', 'fale isto', 'frase'];
    const leaky = rows.filter((r) => (r.action.startsWith('voice_') || r.action === 'typed_confirmation') && words.some((w) => r.detail.toLowerCase().includes(w.toLowerCase())));
    check('no voice_* nor typed_confirmation row contains spoken or transcribed text', leaky.length === 0, JSON.stringify(leaky.map((r) => `${r.action} ${r.detail}`)));
    const confirms = rows.filter((r) => r.action === 'typed_confirmation');
    check('typed_confirmation rows from the voice: exactly the two spoken short forms, origin voice', confirms.length === 2 && confirms.every((r) => r.d?.origin === 'voice'), JSON.stringify(confirms.map((r) => r.d)));
    const search = async (q) => (await request(page, { type: 'search_messages', query: q })).result?.hits;
    const control = await search('infra');
    check('the history holds the spoken utterance (positive control)', Array.isArray(control) && control.length >= 1, `${control?.length} hits`);
    for (const q of ['confirmo', 'parar', 'destrutivo', 'clique']) {
      const hits = await search(q);
      check(`nothing else reached the history: no "${q}"`, Array.isArray(hits) && hits.length === 0, JSON.stringify(hits));
    }
  }
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  try {
    if (app) {
      const page = app.windows()[0];
      if (page) await shot(page, '3b-final.png').catch(() => {});
    }
  } catch {
    /* best effort */
  }
  await app?.close().catch(() => {});
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
  check('daemon exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  const left = [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`);
  check('no tracked process left (electron and jarbasd)', !!dead, left.join(','));
  for (const [, p] of pids) forceKill(p);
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
