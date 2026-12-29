// End-to-end check of Plan 3B.1 (voice onboarding), spec §2–§6, with fake engines, the fake trainer, injected audio and
// the scripted brain.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/setup-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir, with JARBAS_TEST_BRAIN=scripted,
// JARBAS_TEST_VOICE=fake and JARBAS_TEST_HOME=<tmp>/home — the stand-in for `~`, accepted by main only inside the fake
// gate. whisper/piper are the fixture scripts; the trainer is fake-pipeline.mjs in <dataDir>/fake-wakeword (its "model"
// is a copy of the repository's jarbas.onnx, so the hidden window can load it; its mode comes from the marker
// <dataDir>/voice/run/fake-train.txt: #fail-train, #slow); audio is injected through main's TEST ONLY hook. No real
// microphone, no real Python, no `claude`. The parent's JARBAS_* variables never reach the app (only the three test
// switches do). Needs a display; not part of `pnpm test`.
//
// Scenario: first run (Item 0: it no longer opens by itself — Voz → Configurar…) → the assistant (nothing effectful, nothing on disk) → ① "Baixar" starts nothing
// under the fake gate, "Ligar a voz" → ② the meter (levels only while on, ≤ 4/s) and two claps ✓ without a turn → ③ 16
// clips (3-2-1, the mic "recording", Ouvir, Regravar, Manter; one deleted and recorded again) into
// <home>/jarbas-wakeword-recordings/<session>/NN.wav + index.json, no audio under the data dir or the repository; claps +
// a phrase open no turn while the assistant is open → ④ the repository model first; a failing retraining and a cancelled
// one leave it; Retreinar → the user model pinned (sha256 of the file) and loaded; a second failing retraining leaves the
// user model → ⑤ the word and the claps ✓ → Concluir (setupDone); closed, the same claps + phrase open a turn and the
// scripted brain answers → Voz: Voltar ao modelo padrão / Usar o modelo da minha voz → audit rows with codes only →
// restart: no assistant, the user model active → a tampered model: wake_user_invalid with the repository model →
// Configurar… → Apagar todas as gravações → no audio anywhere but nothing left in the temporary home either.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedFirstRunDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-setup-shots'));
fs.mkdirSync(shots, { recursive: true });

const PHRASE = 'abre uma sessão do Claude no infra';
/** The whole run should stay under 4 minutes (a warning, not a check: a loaded machine is slower). */
const RUN_BUDGET_MS = 240_000;

const T0 = Date.now();
const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(ok ? 'OK  ' : 'FAIL', `[${Math.round((Date.now() - T0) / 1000)} s]`, name, detail);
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
const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ---- synthetic audio (16 kHz floats), same shapes as voice-check.mjs ----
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
/** A loud voiced stand-in for a spoken clip (peak 0.3: well above "nothing recorded"). */
const voiced = () => concat(Float32Array.from({ length: Math.round(1.5 * SR) }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 220 * i) / SR)), silence(600));
const claps = () => concat(silence(700), clap(3), silence(260), clap(4), silence(1200));
function readWav(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.toString('latin1', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(24), SR);
  let o = 12;
  while (o + 8 <= b.length) {
    const id = b.toString('latin1', o, o + 4);
    const size = b.readUInt32LE(o + 4);
    if (id === 'data') return Float32Array.from({ length: size / 2 }, (_, i) => b.readInt16LE(o + 8 + i * 2) / 32768);
    o += 8 + size + (size % 2);
  }
  throw new Error('no data chunk');
}
/** "Jarbas!" (the held-out fixture): triggers the repository model, so also the fake "user" model (same bytes). */
const jarbas = readWav(path.join(repoRoot, 'tools', 'wakeword', 'fixtures', 'jarbas-sample.wav'));
/** "abre uma sessão do Claude no infra" spoken by Piper; the fake whisper decides the words (fake-transcript.txt). */
const phrase = readWav(path.join(appDir, 'test', 'fixtures', 'voice', 'phrase-sample.wav'));
/** Two claps, then the phrase, then quiet: a whole voice turn when the assistant is closed. */
const turnAudio = () => concat(claps(), phrase, silence(1500));

// ---- audio files on disk: the repository (before/after), the data dir, the temporary home, the real home ----
const AUDIO_EXT = /\.(wav|pcm|raw|flac|ogg|mp3|webm|opus)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', '.pnpm-store']);
function audioUnder(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(p);
      } else if (AUDIO_EXT.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}
/** Every audio file of the repository with its size and mtime, plus every file of tools/wakeword (the real trainer). */
function repoSnapshot() {
  const stat = (p) => {
    const s = fs.statSync(p);
    return `${path.relative(repoRoot, p)}|${s.size}|${s.mtimeMs}`;
  };
  const wakeword = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(p);
      } else wakeword.push(stat(p));
    }
  };
  walk(path.join(repoRoot, 'tools', 'wakeword'));
  return { audio: audioUnder(repoRoot).map(stat), wakeword: wakeword.sort() };
}
const realRecordings = path.join(os.homedir(), 'jarbas-wakeword-recordings');
const realRecordingsState = () => (fs.existsSync(realRecordings) ? fs.readdirSync(realRecordings).sort().join(',') : '<absent>');
const repoBefore = repoSnapshot();
const realBefore = realRecordingsState();

// ---- the temporary world ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-setup-'));
const dataDir = path.join(tmp, 'data');
const home = path.join(tmp, 'home');
fs.mkdirSync(home, { recursive: true });
// Item 0: the guided first run ("Primeiros passos") opens by itself on a fresh data dir; this check is about the voice
// assistant, so only the first run is seeded as done (the voice-settings.json stays absent: voice first run). The
// assistant no longer opens by itself: it is opened by hand below (Voz → Configurar…) — the tutorial offers it at its end
// (first-run-check.mjs covers that).
seedFirstRunDone(dataDir);
const recRoot = path.join(home, 'jarbas-wakeword-recordings');
const prefsFile = path.join(dataDir, 'desktop', 'voice-settings.json');
const wakeDir = path.join(dataDir, 'voice', 'wake');
const userModel = path.join(wakeDir, 'jarbas-user.onnx');
const repoModel = path.join(appDir, 'resources', 'voice', 'jarbas.onnx');
/** Taken before the app starts: no retraining, failing or not, may ever touch the repository's model. */
const repoModelSha = sha(repoModel);
const markers = path.join(dataDir, 'voice', 'run');
const runtime = path.join(dataDir, 'run', 'daemon.json');
/** The parent's environment without any JARBAS_* (only the three test switches below reach the app). */
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'JARBAS_TEST_HUD' || !k.toUpperCase().startsWith('JARBAS_')));
const readPrefs = () => {
  try {
    return JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
  } catch {
    return {};
  }
};
const fileSha = (f) => (fs.existsSync(f) ? sha(f) : undefined);
const tmpOuts = () => (fs.existsSync(wakeDir) ? fs.readdirSync(wakeDir).filter((n) => /^tmp-/.test(n) || n.endsWith('.prev.onnx')) : []);
/** The fake trainer's mode (read by fake-pipeline.mjs from <out>/../../run/fake-train.txt); '' = success. */
const trainMode = (mode) => {
  fs.mkdirSync(markers, { recursive: true });
  const f = path.join(markers, 'fake-train.txt');
  if (mode) fs.writeFileSync(f, mode);
  else fs.rmSync(f, { force: true });
};
const transcript = (text) => {
  fs.mkdirSync(markers, { recursive: true });
  fs.writeFileSync(path.join(markers, 'fake-transcript.txt'), text);
};

const pids = new Map();
let launches = 0;
async function launch() {
  const a = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dataDir],
    cwd: repoRoot,
    env: { ...baseEnv, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HOME: home },
  });
  pids.set(`electron-${++launches}`, a.process().pid);
  return a;
}
/** The main window (not the hidden audio window, which may be created first on a launch with the voice on). */
async function mainWindow(a) {
  const isMain = (w) => /\/index\.html(?:[?#].*)?$/.test(w.url());
  return waitFor(async () => a.windows().find(isMain) ?? (await a.waitForEvent('window', { timeout: 1000 }).catch(() => undefined), a.windows().find(isMain)), 'main window', 30_000);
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
async function closeApp(a) {
  await a.close().catch(() => {});
  await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
}

// ---- main-process observation (TEST ONLY hook + a counting listener on the audio channel) ----
const voiceState = (app) => app.evaluate(() => globalThis.__jarbasVoiceTest?.state());
const setupState = async (app) => (await voiceState(app))?.setup;
const inject = (app, samples) => app.evaluate((_e, s) => globalThis.__jarbasVoiceTest.inject(s), Array.from(samples));
/** Counts what the hidden window sends main: observation only, nothing is changed. */
const watchAudio = (app) =>
  app.evaluate(({ ipcMain }) => {
    const c = { pcm: 0, recorded: 0, ready: 0, level: 0, playing: 0, wake: 0 };
    globalThis.__e2eAudio = c;
    ipcMain.on('jarbas:audio:a2m', (_e, m) => {
      if (m?.type === 'pcm') c.pcm++;
      else if (m?.type === 'recorded') c.recorded++;
      else if (m?.type === 'ready') c.ready++;
      else if (m?.type === 'level') c.level++;
      else if (m?.type === 'wake') c.wake++;
      else if (m?.type === 'playback' && m.idle === false) c.playing++;
    });
  });
const audioCounts = (app) => app.evaluate(() => ({ ...globalThis.__e2eAudio }));
/** The daemon's audit rows (append-only table in jarbas.db), read-only from this process. */
function auditRows() {
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
  try {
    return db
      .prepare('SELECT id, action, detail FROM audit ORDER BY id')
      .all()
      .map((r) => ({
        ...r,
        d: (() => {
          try {
            return JSON.parse(r.detail);
          } catch {
            return undefined;
          }
        })(),
      }));
  } finally {
    db.close();
  }
}
const rowsOf = (action) => auditRows().filter((r) => r.action === action);

// ---- renderer observation ----
const dialog = (page) => page.locator('[role="dialog"][aria-modal="true"]');
const dialogTitle = (page) => dialog(page).locator('h2').innerText().catch(() => '');
const button = (page, name) => dialog(page).getByRole('button', { name, exact: true });
const heading = (page, name) => waitFor(async () => (await dialog(page).getByRole('heading', { name }).count()) === 1, name, 10_000);
// every alert in the dialog (a second one must not turn the text into '' through a strict-mode error)
const alertText = (page) => dialog(page).getByRole('alert').allInnerTexts().then((t) => t.join(' | ')).catch(() => '');
const shot = (page, name) => page.screenshot({ path: path.join(shots, name) });
const panel = (page) => page.locator('.jd-panel');
async function openPanel(page) {
  if ((await panel(page).count()) === 0) {
    await page.keyboard.press('Control+j');
    await waitFor(async () => (await panel(page).count()) === 1, 'conversation panel');
  }
}

/** The countdown values (state) and whether the button read "Gravando em N…", seen during any take. */
const countdowns = new Set();
let sawCountdownLabel = false;
/** One take in step ③: the record button → 3-2-1 → the window records 2 s of the injected voice → a pending clip. */
async function take(app, page, label, what, onRecording) {
  await button(page, label).click();
  await waitFor(async () => {
    const s = await voiceState(app);
    if (s?.setup?.countdown !== undefined) {
      countdowns.add(s.setup.countdown);
      if (!sawCountdownLabel) sawCountdownLabel = (await dialog(page).getByRole('button', { name: `Gravando em ${s.setup.countdown}…`, exact: true }).count()) === 1;
    }
    return s?.mic === 'recording';
  }, `${what}: recording`, 10_000);
  await onRecording?.();
  await inject(app, voiced());
  await waitFor(async () => (await setupState(app))?.pending === true, `${what}: pending`, 10_000);
}
/** One clip in step ③: take → (extra) → Manter → kept as number n. */
async function recordOne(app, page, n, extra = {}) {
  await take(app, page, 'Gravar', `clip ${n}`, extra.recording);
  await extra.pending?.();
  await button(page, 'Manter').click();
  await waitFor(async () => (await setupState(app))?.clips.items.some((c) => c.n === n), `clip ${n}: kept`, 10_000);
}

let app;
/** The main window of the current launch (also what the error screenshot shows). */
let page;
let exitCode = 0;
const t0 = Date.now();
try {
  app = await launch();
  page = await mainWindow(app);
  await connected(page);
  await watchAudio(app);
  check('the TEST ONLY voice hook is installed (fake gate on a temporary data dir)', (await voiceState(app)) !== undefined);

  // ---- first run ----
  await sleep(2500); // long enough for a (wrong) automatic opening to show
  check('first run (no voice-settings.json): the assistant does NOT open by itself any more', (await dialog(page).count()) === 0 && !fs.existsSync(prefsFile));
  await page.getByRole('button', { name: 'Abrir voz' }).click();
  await waitFor(async () => (await dialogTitle(page)) === 'Voz', 'voice dialog');
  await button(page, 'Configurar…').click();
  const opened = await reached(async () => (await dialogTitle(page)) === 'Configurar a voz', 'assistant opened via Voz → Configurar…', 15_000);
  check('Voz → Configurar… opens the assistant (still first run: nothing on disk yet)', !!opened && !fs.existsSync(prefsFile));
  await heading(page, 'Passo 1 de 5 — Motores');
  const s0 = await voiceState(app);
  check(
    '…and nothing effectful happened: the voice off, the assistant idle, no recordings folder, no clips',
    s0?.enabled === false && s0?.setup?.phase === 'idle' && s0.setup.setupDone === false && s0.setup.clips.count === 0 && !fs.existsSync(recRoot),
    JSON.stringify({ enabled: s0?.enabled, phase: s0?.setup?.phase }),
  );
  await shot(page, '3b1-step1.png');

  // ---- ① engines: "Baixar" never downloads under the fake gate; "Ligar a voz" ----
  {
    // 3B.2: the packs come first; the individual items are folded behind "Itens individuais"
    const packs = await dialog(page).getByRole('button', { name: /^Baixar pacote / }).count();
    check('① three packs are offered (Leve, Padrão, Super Jarbas)', packs === 3, `${packs} packs`);
    await dialog(page).locator('summary', { hasText: 'Itens individuais' }).click();
    const baixar = dialog(page).getByRole('button', { name: /^Baixar (?!pacote )/ });
    const offered = await baixar.count();
    if (offered > 0) await baixar.first().click();
    await sleep(1500);
    const s = await voiceState(app);
    const downloads = rowsOf('voice_engine').filter((r) => r.d?.action === 'download').length;
    check(
      '① the engines list offers "Baixar"; under the fake gate a click starts nothing (no download audited, nothing "baixando")',
      offered > 0 && downloads === 0 && !s?.items.some((i) => i.state === 'downloading'),
      `${offered} offered`,
    );
    check('① the fake engines count as ready (whisper and piper)', s?.engines.whisper === 'ready' && s?.engines.piper === 'ready');
  }
  await dialog(page).getByRole('checkbox', { name: 'Ligar a voz' }).click();
  const on = await reached(async () => {
    const s = await voiceState(app);
    return s?.enabled && s.mic === 'watching' && s.setup?.recordReady && (await audioCounts(app)).ready > 0;
  }, 'voice on', 20_000);
  check('① "Ligar a voz": watching, the audio window ready, recording possible', !!on);
  check('① still nothing on disk but the prefs (no recordings folder before a kept clip)', !fs.existsSync(recRoot) && readPrefs().enabled === true && readPrefs().setupDone === undefined);
  await button(page, 'Próximo').click();

  // ---- ② microphone ----
  await heading(page, 'Passo 2 de 5 — Microfone');
  {
    const c = (await setupState(app))?.checks;
    check('② (control) the checks start unticked', c?.clap === false && c?.word === false, JSON.stringify(c));
  }
  const lv0 = (await audioCounts(app)).level;
  await sleep(800);
  check('② no level before "Testar microfone"', (await audioCounts(app)).level === lv0);
  await button(page, 'Testar microfone').click();
  const metered = await reached(async () => (await audioCounts(app)).level >= lv0 + 3 && (await page.getByLabel('Nível do microfone').count()) === 1, 'levels', 5000);
  check('② "Testar microfone": levels arrive and the meter shows', !!metered);
  const la = (await audioCounts(app)).level;
  await sleep(2000);
  const lb = (await audioCounts(app)).level;
  check('② at most ~4 levels per second', lb - la >= 1 && lb - la <= 9, `${lb - la} in 2 s`);
  await shot(page, '3b1-step2.png');
  const pcm0 = (await audioCounts(app)).pcm;
  const wake0 = (await audioCounts(app)).wake;
  await inject(app, claps());
  const clapOk = await reached(async () => (await setupState(app))?.checks.clap === true, 'claps check', 8000);
  check(
    '② two claps → ✓ (the window woke), and no turn (phase sleeping, no turn PCM)',
    !!clapOk && (await audioCounts(app)).wake > wake0 && (await voiceState(app))?.phase === 'sleeping' && (await audioCounts(app)).pcm === pcm0,
  );
  await button(page, 'Próximo').click();
  await sleep(400);
  const l1 = (await audioCounts(app)).level;
  await sleep(1000);
  check('② leaving the step turns the meter off', (await audioCounts(app)).level === l1 && (await setupState(app))?.meterOn === false);

  // ---- ③ record ----
  await heading(page, 'Passo 3 de 5 — Gravar a sua voz (opcional)');
  let sawMic = false;
  for (let n = 1; n <= 16; n++) {
    await recordOne(app, page, n, {
      recording:
        n === 1
          ? undefined
          : async () => {
              if (!sawMic) sawMic = (await page.locator('[data-ui="mic"]').getAttribute('data-mic')) === 'recording';
            },
      pending:
        n === 1
          ? async () => {
              check('③ 3-2-1 before the clip (state and the button label)', [3, 2, 1].every((c) => countdowns.has(c)) && sawCountdownLabel, JSON.stringify([...countdowns]));
              check('③ before "Manter" nothing is on disk', !fs.existsSync(recRoot));
              const p0 = (await audioCounts(app)).playing;
              await button(page, 'Ouvir').click();
              check('③ "Ouvir" plays the clip in the hidden window', !!(await reached(async () => (await audioCounts(app)).playing > p0, 'clip played', 5000)));
            }
          : n === 2
            ? async () => {
                // Regravar: the pending take is dropped and a new one is taken (still clip 2)
                const r0 = (await audioCounts(app)).recorded;
                await take(app, page, 'Regravar', 'clip 2 again');
                const s = await setupState(app);
                check('③ "Regravar" takes the clip again (one more recording, still pending, nothing kept for it)', (await audioCounts(app)).recorded === r0 + 1 && s?.pending === true && s.clips.count === 1);
              }
            : undefined,
    });
  }
  check('③ the island mic read "recording" during a clip', sawMic);
  const sessions = fs.readdirSync(recRoot);
  const session = path.join(recRoot, sessions[0] ?? '');
  // the store publishes a clip once index.json lists it; under load the last rename may still be landing — wait for an
  // index with the 16 clips and no temporary file before judging the folder
  await reached(
    () => {
      try {
        const names = fs.readdirSync(session);
        const idx = JSON.parse(fs.readFileSync(path.join(session, 'index.json'), 'utf8'));
        return idx.clips?.length === 16 && !names.some((f) => f.endsWith('.tmp'));
      } catch {
        return false;
      }
    },
    'index.json with the 16 clips and no *.tmp',
    10_000,
  );
  const files = fs.readdirSync(session).sort();
  check(
    '③ 16 clips in <home>/jarbas-wakeword-recordings/<AAAAMMDD-HHMMSS>/ plus index.json',
    sessions.length === 1 && /^\d{8}-\d{6}$/.test(sessions[0]) && files.length === 17 && files.includes('index.json') && files.includes('16.wav'),
    files.join(','),
  );
  const wav = fs.readFileSync(path.join(session, '01.wav'));
  check('③ each clip: RIFF, 16 kHz, mono, 16 bit, 2 s', wav.toString('latin1', 0, 4) === 'RIFF' && wav.readUInt32LE(24) === 16_000 && wav.readUInt16LE(22) === 1 && wav.readUInt16LE(34) === 16 && wav.length === 44 + 64_000);
  const index = JSON.parse(fs.readFileSync(path.join(session, 'index.json'), 'utf8'));
  check('③ index.json lists the 16 clips, alternating "Jarbas" / "ei Jarbas"', index.clips.length === 16 && index.clips[0].phrase === 'Jarbas' && index.clips[1].phrase === 'ei Jarbas' && index.clips[15].file === '16.wav');
  const counts = await audioCounts(app);
  check('③ the clips crossed as `recorded` (16 + 1 retake), never as turn PCM', counts.recorded === 17 && counts.pcm === pcm0, JSON.stringify(counts));
  {
    // positive control first: the clips are audio files the walker finds
    const inTmp = audioUnder(tmp);
    check('③ (control) the audio walker finds the 16 clips in the temporary home', audioUnder(home).length === 16);
    check('③ every audio file under the temporary world is a clip in the recordings session (none under the data dir)', inTmp.length === 16 && inTmp.every((f) => f.startsWith(session + path.sep)) && audioUnder(dataDir).length === 0, inTmp.filter((f) => !f.startsWith(session)).join(','));
  }
  await dialog(page).getByText(/^Ver gravações/).click();
  await button(page, 'Apagar o clipe 16').click();
  await waitFor(async () => (await setupState(app))?.clips.count === 15, 'clip 16 deleted');
  check('③ "Apagar" removes the clip from disk and the list', !fs.existsSync(path.join(session, '16.wav')) && (await dialog(page).getByRole('button', { name: 'Apagar o clipe 16' }).count()) === 0);
  await recordOne(app, page, 17);
  check('③ the next clip is number 17 (numbers are never reused)', fs.existsSync(path.join(session, '17.wav')) && (await setupState(app))?.clips.count === 16);
  check('③ the list shows the 16 clips', (await dialog(page).getByRole('list', { name: 'Clipes gravados' }).getByRole('listitem').count()) === 16);
  await shot(page, '3b1-step3.png');
  {
    // no turn while the assistant is open: two claps + a phrase wake the window but open nothing
    transcript(PHRASE);
    const c0 = await audioCounts(app);
    const turns0 = rowsOf('voice_turn').length;
    await inject(app, turnAudio());
    const woke = await reached(async () => (await audioCounts(app)).wake > c0.wake, 'wake in step 3', 8000);
    await sleep(5000);
    const c1 = await audioCounts(app);
    const s = await voiceState(app);
    check(
      '③ assistant open: claps + a phrase wake the window but open no turn (no PCM, no voice_turn, sleeping)',
      !!woke && c1.pcm === c0.pcm && rowsOf('voice_turn').length === turns0 && s?.phase === 'sleeping' && s.setup?.clips.count === 16,
      JSON.stringify({ wake: [c0.wake, c1.wake], pcm: [c0.pcm, c1.pcm], phase: s?.phase }),
    );
  }
  await button(page, 'Próximo').click();

  // ---- ④ retrain ----
  await heading(page, 'Passo 4 de 5 — Retreinar a palavra');
  {
    const s = await setupState(app);
    check('④ (control) before retraining the repository model is in use', s?.modelKind === 'repo' && !readPrefs().wakeModel && !fs.existsSync(userModel) && s.envReady && s.retrainAvailable);
  }
  // a failing retraining: the repository model stays
  trainMode('#fail-train');
  await button(page, 'Retreinar').click();
  {
    const failed = await reached(async () => (await setupState(app))?.lastError === 'train_failed', 'train failed', 30_000);
    const s = await setupState(app);
    const text = await alertText(page);
    check('④ a failing retraining: error train_failed at the step "treinando", shown with its fixed label', !!failed && s?.phase === 'error' && s.failedStep === 'train' && text.includes('o retreino falhou; o modelo anterior continua (etapa: treinando)'), JSON.stringify({ text, phase: s?.phase, failedStep: s?.failedStep, lastError: s?.lastError }));
    check('④ …the repository model untouched: no user model, no pin, no leftover output', s?.modelKind === 'repo' && !fs.existsSync(userModel) && !readPrefs().wakeModel && tmpOuts().length === 0 && sha(repoModel) === repoModelSha, tmpOuts().join(','));
    await shot(page, '3b1-step4-failed.png');
  }
  // a cancelled retraining (the fake trainer hangs): progress shows, Cancelar stops it
  trainMode('#slow');
  await button(page, 'Retreinar').click();
  {
    const running = await reached(async () => {
      const s = await setupState(app);
      return s?.phase === 'training' && s.progress !== undefined && (await dialog(page).getByRole('progressbar', { name: 'Progresso do retreino' }).count()) === 1;
    }, 'training with progress', 20_000);
    check('④ Retreinar: phase training, the progress (step and %) shows', !!running && (await dialog(page).getByText(/conferindo os arquivos · \d+%/).count()) === 1);
    check('④ while training, the output folder is <dataDir>/voice/wake/tmp-<rand>', tmpOuts().some((n) => /^tmp-[0-9a-f]{12}$/.test(n)), tmpOuts().join(','));
    await shot(page, '3b1-step4-training.png');
    await button(page, 'Cancelar retreino').click();
    const cancelled = await reached(async () => (await setupState(app))?.lastError === 'train_cancelled', 'train cancelled', 20_000);
    const s = await setupState(app);
    check('④ "Cancelar retreino" stops it: train_cancelled, the repository model, no output left', !!cancelled && s?.phase === 'error' && s.modelKind === 'repo' && !fs.existsSync(userModel) && tmpOuts().length === 0 && sha(repoModel) === repoModelSha && (await alertText(page)).includes('retreino cancelado'));
  }
  // the successful retraining
  trainMode('');
  const ready0 = (await audioCounts(app)).ready;
  await button(page, 'Retreinar').click();
  const trained = await reached(async () => (await setupState(app))?.phase === 'done', 'retrained', 60_000);
  check('④ Retreinar (fake trainer) → done, the user model active', !!trained && (await setupState(app))?.modelKind === 'user');
  const prefs = readPrefs();
  check(
    '④ the pin in voice-settings.json is the sha256 of <dataDir>/voice/wake/jarbas-user.onnx, 16 clips',
    prefs.wakeModel?.kind === 'user' && fs.existsSync(userModel) && prefs.wakeModel.sha256 === sha(userModel) && prefs.wakeModel.clips === 16,
    JSON.stringify(prefs.wakeModel ?? null),
  );
  check('④ (the fake "trained" a copy of the repository model: same bytes)', sha(userModel) === sha(repoModel));
  check(
    '④ no output folder left, the results kept, the fake trainer in its own folder (never tools/wakeword)',
    tmpOuts().length === 0 && fs.existsSync(path.join(wakeDir, 'jarbas-user.results.md')) && fs.existsSync(path.join(dataDir, 'fake-wakeword')),
  );
  const reloaded = await reached(async () => (await audioCounts(app)).ready > ready0 && (await voiceState(app))?.engines.wake === 'ready', 'models reloaded', 15_000);
  check('④ the hidden window loaded the models again (wake ready)', !!reloaded);
  check('④ the dialog shows the verification', (await dialog(page).getByText('Verificação: passou; o modelo da sua voz está ativo').count()) === 1);
  await shot(page, '3b1-step4.png');
  {
    // a second failing retraining: the user model (file and pin) stays
    const pinned = sha(userModel);
    trainMode('#fail-train');
    await button(page, 'Retreinar').click();
    const failed = await reached(async () => (await setupState(app))?.lastError === 'train_failed', 'second train failed', 30_000);
    trainMode('');
    const s = await setupState(app);
    check('④ a failing retraining over the user model leaves it: same file, same pin, still active', !!failed && fileSha(userModel) === pinned && readPrefs().wakeModel?.sha256 === pinned && s?.modelKind === 'user' && tmpOuts().length === 0 && sha(repoModel) === repoModelSha);
  }
  await button(page, 'Próximo').click();

  // ---- ⑤ test ----
  await heading(page, 'Passo 5 de 5 — Testar');
  {
    const c = (await setupState(app))?.checks;
    check('⑤ (control) the checks start unticked again', c?.clap === false && c?.word === false, JSON.stringify(c));
  }
  const pcm1 = (await audioCounts(app)).pcm;
  const word = concat(silence(300), jarbas, silence(1500));
  const wordAt = Date.now();
  await inject(app, word);
  check('⑤ "Jarbas" (the user model) → ✓ palavra', !!(await reached(async () => (await setupState(app))?.checks.word === true, 'word check', 10_000)));
  // An injection is mixed into whatever is still playing (buffers overlay), and the clap detector needs quiet before
  // the first onset: the claps go in only once the whole word buffer has played out, plus 1 s of margin.
  await sleep(Math.max(0, wordAt + Math.ceil((word.length / SR) * 1000) + 1000 - Date.now()));
  const wake5 = (await audioCounts(app)).wake;
  await inject(app, claps());
  const clap2 = await reached(async () => (await setupState(app))?.checks.clap === true, 'clap check', 8000);
  check(
    '⑤ two claps → ✓ palmas (the window woke); no turn opened',
    !!clap2 && (await audioCounts(app)).wake > wake5 && (await voiceState(app))?.phase === 'sleeping' && (await audioCounts(app)).pcm === pcm1,
    JSON.stringify({ wake: [wake5, (await audioCounts(app)).wake], checks: (await setupState(app))?.checks, phase: (await voiceState(app))?.phase }),
  );
  check('⑤ the dialog shows both checks', (await dialog(page).getByText('✓ palavra ouvida').count()) === 1 && (await dialog(page).getByText('✓ palmas ouvidas').count()) === 1);
  await shot(page, '3b1-step5.png');
  await button(page, 'Concluir').click();
  await waitFor(async () => (await dialog(page).count()) === 0, 'assistant closed');
  check('⑤ Concluir saves setupDone and closes the assistant', !!(await reached(async () => readPrefs().setupDone === true && (await setupState(app))?.setupDone === true, 'setupDone', 5000)));

  // ---- closed: the same claps + phrase open a turn and the scripted brain answers (positive control of ③) ----
  {
    transcript(PHRASE);
    const turns0 = rowsOf('voice_turn').length;
    // ⑤ just injected a word and two claps: the clap detector needs quiet before a first onset and the word wake has
    // its own refractory, so let the audio window settle before the same audio is expected to open a turn
    await sleep(3000);
    const c0 = await audioCounts(app);
    await inject(app, turnAudio());
    const listening = await reached(async () => (await voiceState(app))?.phase === 'listening', 'turn', 15_000);
    check('closed: claps + the phrase open a turn again (listening, PCM flows)', !!listening && !!(await reached(async () => (await audioCounts(app)).pcm > c0.pcm, 'turn pcm', 8000)));
    await openPanel(page);
    const answered = await reached(async () => (await panel(page).innerText().catch(() => '')).includes(`ok: ${PHRASE}`), 'scripted answer', 25_000);
    const mine = await panel(page).locator('.jd-msg.me').allInnerTexts().catch(() => []);
    check('…the brain got the spoken text once (voice_turn audited, the scripted answer) — the turn blocked in ③ never reached it', !!answered && rowsOf('voice_turn').length === turns0 + 1 && mine.filter((t) => t.includes(PHRASE)).length === 1, JSON.stringify(mine));
    await reached(async () => (await voiceState(app))?.phase === 'sleeping', 'turn over', 30_000);
    await page.keyboard.press('Control+j');
  }

  // ---- Voz: default / user model ----
  await page.getByRole('button', { name: 'Abrir voz' }).click();
  await waitFor(async () => (await dialogTitle(page)) === 'Voz', 'voice dialog');
  check('Voz shows the user model', (await dialog(page).getByText('Modelo da palavra: treinado com a sua voz').count()) === 1);
  await shot(page, '3b1-voz-user.png');
  await dialog(page).getByRole('tab', { name: 'Chamar' }).click();
  await dialog(page).getByRole('tabpanel').getByText('Avançado', { exact: true }).click();
  await button(page, 'Voltar ao modelo padrão').click();
  const def = await reached(async () => !readPrefs().wakeModel && readPrefs().savedUserModel?.sha256 === sha(userModel) && (await setupState(app))?.modelKind === 'repo', 'default model', 8000);
  check('"Voltar ao modelo padrão": the pin put aside, the file kept, the repository model', !!def && fs.existsSync(userModel) && (await dialog(page).getByText('Modelo da palavra: padrão (vozes sintéticas)').count()) === 1);
  await button(page, 'Usar o modelo da minha voz').click();
  const back = await reached(async () => readPrefs().wakeModel?.sha256 === sha(userModel) && !readPrefs().savedUserModel && (await setupState(app))?.modelKind === 'user', 'user model back', 8000);
  check('"Usar o modelo da minha voz": the pin is back, the user model active', !!back);
  await button(page, 'Fechar').click();
  await waitFor(async () => (await dialog(page).count()) === 0, 'voice dialog closed');

  // ---- restart: no assistant, the user model active ----
  await closeApp(app);
  app = await launch();
  page = await mainWindow(app);
  await connected(page);
  await watchAudio(app);
  const userActive = await reached(async () => {
    const s = await voiceState(app);
    return s?.setup?.modelKind === 'user' && s.engines.wake === 'ready' && s.notice === undefined && s.enabled;
  }, 'user model after restart', 20_000);
  check('restart: the pinned user model is loaded (wake ready, no notice)', !!userActive);
  await sleep(1500);
  check('restart: setupDone → the assistant does not open by itself', (await dialog(page).count()) === 0 && (await setupState(app))?.setupDone === true);

  // ---- a tampered user model: the repository model and the notice ----
  await closeApp(app);
  fs.appendFileSync(userModel, Buffer.from('x'));
  app = await launch();
  page = await mainWindow(app);
  await connected(page);
  await watchAudio(app);
  const fell = await reached(async () => {
    const s = await voiceState(app);
    return s?.notice === 'wake_user_invalid' && s.engines.wake === 'ready' && s.setup?.modelKind === 'repo';
  }, 'fallback', 20_000);
  check('a tampered user model: notice wake_user_invalid, the repository model in use (modelKind repo, wake ready)', !!fell);
  check(
    '…audited as voice_engine {wake, verify_failed} and voice_setup model_invalid',
    !!(await reached(() => rowsOf('voice_engine').some((r) => r.d?.engine === 'wake' && r.d?.action === 'verify_failed') && rowsOf('voice_setup').some((r) => r.d?.action === 'model_invalid'), 'audit of the fallback', 10_000)),
  );

  // ---- Configurar… → Apagar todas as gravações (the earlier session too) ----
  await page.getByRole('button', { name: 'Abrir voz' }).click();
  await waitFor(async () => (await dialogTitle(page)) === 'Voz', 'voice dialog');
  await button(page, 'Configurar…').click();
  await waitFor(async () => (await dialogTitle(page)) === 'Configurar a voz', 'assistant via Configurar…');
  await waitFor(async () => (await setupState(app))?.recordReady === true, 'record ready', 20_000);
  await button(page, '3. Gravar a sua voz (opcional)').click();
  await heading(page, 'Passo 3 de 5 — Gravar a sua voz (opcional)');
  check('(control) the earlier session is still on disk before "Apagar todas as gravações"', audioUnder(recRoot).length === 16);
  await button(page, 'Apagar todas as gravações').click();
  await button(page, 'Confirmar: apagar todas as gravações').click();
  const gone = await reached(async () => fs.existsSync(recRoot) && fs.readdirSync(recRoot).length === 0, 'recordings deleted', 8000);
  check('"Apagar todas as gravações" removes the clips of the earlier session too', !!gone);
  await shot(page, '3b1-final.png');
  await button(page, 'Fechar').click();
  await waitFor(async () => (await dialog(page).count()) === 0, 'assistant closed');
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
  try {
    if (page) await shot(page, '3b1-error.png');
  } catch {
    /* best effort */
  }
} finally {
  await app?.close().catch(() => {});
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
  check('daemon exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  const left = [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`);
  check('no tracked process left (electron and jarbasd)', !!dead, left.join(','));
  for (const [, p] of pids) forceKill(p);
}

// ---- after the run: audio only ever in the temporary home (and none left there), nothing in the repository ----
{
  const inData = audioUnder(dataDir);
  check('after the run: no audio file anywhere under the data dir', fs.existsSync(dataDir) && inData.length === 0, inData.join(','));
  const after = repoSnapshot();
  const added = after.audio.filter((x) => !repoBefore.audio.includes(x));
  const removed = repoBefore.audio.filter((x) => !after.audio.includes(x));
  check(
    'after the run: the repository has exactly the audio files it had (none added or changed; the fixtures are there)',
    repoBefore.audio.some((x) => x.includes('jarbas-sample.wav')) && added.length === 0 && removed.length === 0,
    JSON.stringify({ added, removed }),
  );
  const ww = after.wakeword.filter((x) => !repoBefore.wakeword.includes(x)).concat(repoBefore.wakeword.filter((x) => !after.wakeword.includes(x)));
  check('after the run: tools/wakeword is untouched (the fake trainer ran in the data dir)', ww.length === 0, ww.join(','));
  check('after the run: the real ~/jarbas-wakeword-recordings is untouched', realRecordingsState() === realBefore, realBefore);
  check('after the run: the repository model resources/voice/jarbas.onnx is unchanged', fileSha(repoModel) === repoModelSha);
  // the audit of the whole run (restart, tampered model and "apagar todas" included): codes and counters only
  let rows = [];
  try {
    rows = auditRows();
  } catch (e) {
    log('audit unreadable', e instanceof Error ? e.message : e);
  }
  const setupRows = rows.filter((r) => r.action === 'voice_setup');
  const bad = setupRows.filter((r) => JSON.stringify(Object.keys(r.d ?? {}).sort()) !== JSON.stringify(['action', 'clips', 'step']) || !Number.isInteger(r.d.clips));
  check('audit: voice_setup rows carry exactly step, action, clips', setupRows.length > 20 && bad.length === 0, `${setupRows.length} rows; ${JSON.stringify(bad.slice(0, 3).map((r) => r.detail))}`);
  const acts = new Set(setupRows.map((r) => r.d?.action));
  const expected = ['open', 'close', 'record', 'keep', 'delete', 'delete_all', 'train', 'train_failed', 'cancel', 'trained', 'finish', 'use_default_model', 'use_user_model', 'model_invalid'];
  check(`audit: the assistant is recorded (${expected.join(', ')})`, expected.every((a) => acts.has(a)), [...acts].join(','));
  const needles = [home, tmp, dataDir, os.homedir(), 'jarbas-wakeword', '.wav', '.onnx', 'index.json', 'jarbas', 'abre', 'infra', 'sessão', 'sessao'];
  const leaky = rows.filter(
    (r) => r.action.startsWith('voice_') && needles.some((x) => r.detail.toLowerCase().includes(x.toLowerCase()) || r.detail.toLowerCase().includes(JSON.stringify(x).slice(1, -1).toLowerCase())),
  );
  check('audit: no path, file name or phrase in any voice_* row', rows.some((r) => r.action.startsWith('voice_')) && leaky.length === 0, JSON.stringify(leaky.map((r) => r.detail)));
  const elapsed = Date.now() - t0;
  if (elapsed >= RUN_BUDGET_MS) log(`WARNING: the run took ${Math.round(elapsed / 1000)} s (budget ${RUN_BUDGET_MS / 1000} s; a loaded machine?)`);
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
