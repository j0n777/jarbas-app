// End-to-end check of Plan 3R (routines), spec §8, with fake engines, injected audio and the scripted brain.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/routines-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir (never the real %APPDATA%), with
// JARBAS_TEST_BRAIN=scripted and JARBAS_TEST_VOICE=fake (the fixture whisper/piper; synthetic claps and the Piper
// phrase sample injected into the hidden window through main's TEST ONLY hook). No microphone, no `claude`. Needs a
// display; not part of `pnpm test`.
//
// Scenario: the disabled sample is created in <dataDir>/desktop/routines.json and listed, with the three ready routines offered → the voice on → three
// claps with no routine enabled: nothing → "Três palmas" enabled → three claps → "Pois não." + the briefing spoken, no
// turn (no PCM, never "listening"), voice_wake {claps 3} and voice_routine {claps3} audited → two claps still open a
// turn → the ready "Bom dia" added from "Prontas" and enabled → claps + "bom dia" (no name) → the whole show on the fake world,
// nothing to the brain → the music picker (list, search on the fake Spotify, link) → a routine made in
// the editor: lower_autonomy equal → no-op; raised → autonomy_raise refused; brain_say destructive → pending, never
// confirmed → a non-risk pending request: a brain_say "confirmo N" is refused by the editor (fixed label) and by main
// (direct routines_set), the request stays pending → the audit holds codes only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-routines-shots'));
fs.mkdirSync(shots, { recursive: true });

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The canvas window by its page URL: with the HUD window (hud.html) and the audio window around, `firstWindow()` can be any of them. */
async function canvasWindow(app) {
  await app.firstWindow();
  const until = Date.now() + 60_000;
  for (;;) {
    const page = app.windows().find((w) => w.url().includes('index.html'));
    if (page) return page;
    if (Date.now() > until) throw new Error('no canvas window (index.html) within 60 s');
    await new Promise((r) => setTimeout(r, 200));
  }
}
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

// ---- synthetic audio (16 kHz floats), same shapes as voice-check.mjs ----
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
  let o = 12;
  while (o + 8 <= b.length) {
    const id = b.toString('latin1', o, o + 4);
    const size = b.readUInt32LE(o + 4);
    if (id === 'data') return Float32Array.from({ length: size / 2 }, (_, i) => b.readInt16LE(o + 8 + i * 2) / 32768);
    o += 8 + size + (size % 2);
  }
  throw new Error('no data chunk');
}
const phrase = readWav(path.join(appDir, 'test', 'fixtures', 'voice', 'phrase-sample.wav'));
const claps2 = () => concat(silence(700), clap(3), silence(260), clap(4), silence(1500));
const claps3 = () => concat(silence(700), clap(3), silence(260), clap(4), silence(260), clap(5), silence(1500));
/** Two claps, then the phrase (the fake whisper decides the words), then quiet. */
const turnAudio = () => concat(claps2(), phrase, silence(1500));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-routines-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const routinesFile = path.join(dataDir, 'desktop', 'routines.json');
/** ROUTINE_PROBLEM_LABEL.brain_say_reserved (apps/desktop/src/renderer/routines/model.ts), kept equal by hand. */
/** The level a fresh profile starts at (packages/protocol/src/autonomy.ts DEFAULT_AUTONOMY), read from the source, never pinned here. */
const DEFAULT_AUTONOMY = /DEFAULT_AUTONOMY: AutonomyLevel = '(\w+)'/.exec(fs.readFileSync(path.join(repoRoot, 'packages', 'protocol', 'src', 'autonomy.ts'), 'utf8'))?.[1];
const BRAIN_SAY_RESERVED_LABEL = 'uma rotina nunca confirma nem recusa pedidos: o texto ao Jarbas não pode começar com confirmo ou recuso';
const markers = path.join(dataDir, 'voice', 'run');
const projectDir = path.join(tmp, 'proj');
const victim = path.join(projectDir, 'x');
fs.mkdirSync(victim, { recursive: true });
fs.writeFileSync(path.join(victim, 'a.txt'), 'não apague\n');
const runtime = path.join(dataDir, 'run', 'daemon.json');
const DELETE = win32 ? `Remove-Item -Recurse -Force "${victim}"` : `rm -rf "${victim}"`;
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'JARBAS_TEST_HUD' || !k.toUpperCase().startsWith('JARBAS_')));
/** The stand-in for `~` (accepted by main only inside the fake gate): nothing of this run may land in the real home. */
const home = path.join(tmp, 'home');
fs.mkdirSync(home, { recursive: true });

// ---- audio files on disk (same walker as setup-check.mjs): none may be left under the data dir or the home ----
const AUDIO_EXT = /\.(wav|pcm|raw|flac|ogg|mp3|webm|opus)$/i;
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
      if (e.isDirectory()) walk(p);
      else if (AUDIO_EXT.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

const pids = new Map();
let launches = 0;
/** What main logged (JSON lines on stderr). */
const appLog = [];
async function launch() {
  const a = await electron.launch({ executablePath: electronPath, args: [appDir, '--data-dir', dataDir], cwd: repoRoot, env: { ...baseEnv, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HOME: home } });
  pids.set(`electron-${++launches}`, a.process().pid);
  a.process().stderr?.on('data', (d) => appLog.push(...String(d).split('\n').filter(Boolean)));
  return a;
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

// ---- main-process observation ----
const voiceState = (app) => app.evaluate(() => globalThis.__jarbasVoiceTest?.state());
const phase = async (app) => (await voiceState(app))?.phase;
const inject = (app, samples) => app.evaluate((_e, s) => globalThis.__jarbasVoiceTest.inject(s), Array.from(samples));
const watchAudio = (app) =>
  app.evaluate(({ ipcMain }) => {
    const c = { pcm: 0, wake: 0, wake3: 0, playing: 0, ready: 0 };
    globalThis.__e2eAudio = c;
    ipcMain.on('jarbas:audio:a2m', (_e, m) => {
      if (m?.type === 'pcm') c.pcm++;
      else if (m?.type === 'wake') {
        c.wake++;
        if (m.claps === 3) c.wake3++;
      } else if (m?.type === 'ready') c.ready++;
      else if (m?.type === 'playback' && m.idle === false) c.playing++;
    });
  });
const audioCounts = (app) => app.evaluate(() => ({ ...globalThis.__e2eAudio }));
/** Every voice phase main went through (polled in main itself, 20 ms): "listening" must never appear for a routine. */
const watchPhases = (app) =>
  app.evaluate(() => {
    const seen = [];
    globalThis.__e2ePhases = seen;
    setInterval(() => {
      const p = globalThis.__jarbasVoiceTest?.state()?.phase;
      if (p && seen.at(-1) !== p) seen.push(p);
    }, 20);
  });
const phases = (app) => app.evaluate(() => [...globalThis.__e2ePhases]);
const resetPhases = (app) => app.evaluate(() => void (globalThis.__e2ePhases.length = 0));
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
const routineRows = () => rowsOf('voice_routine').map((r) => r.d);
const readRoutines = () => JSON.parse(fs.readFileSync(routinesFile, 'utf8'));

// ---- renderer helpers ----
const dialog = (page) => page.locator('[role="dialog"][aria-modal="true"]');
const dialogTitle = (page) => dialog(page).locator('h2').innerText().catch(() => '');
const button = (page, name) => dialog(page).getByRole('button', { name, exact: true });
/** An editor field by its exact label ("Ação 1" alone would also match "Texto da ação 1" and "Remover ação 1"). */
const field = (page, label) => dialog(page).getByLabel(label, { exact: true });
/** Screenshots are evidence, not assertions: one that times out under load is logged and the run goes on. */
const shot = (page, name) => page.screenshot({ path: path.join(shots, name), timeout: 15_000 }).catch((e) => log('screenshot skipped', name, e instanceof Error ? e.message.split('\n')[0] : e));
const panel = (page) => page.locator('.jd-panel');
async function openPanel(page) {
  if ((await panel(page).count()) === 0) {
    await page.keyboard.press('Control+j');
    await waitFor(async () => (await panel(page).count()) === 1, 'conversation panel');
  }
}
const userLines = (page) => panel(page).locator('.jd-msg.me').allInnerTexts().catch(() => []);
/** Every brain_* push the renderer receives (brain_message, brain_status, brain_tool…): the brain's activity, counted. */
const watchBrain = (page) =>
  page.evaluate(() => {
    window.__e2eBrain = 0;
    window.jarbas.on((m) => {
      if (m.type === 'push' && String(m.msg?.type).startsWith('brain_')) window.__e2eBrain++;
    });
  });
const brainPushes = (page) => page.evaluate(() => window.__e2eBrain);
async function openRoutines(page) {
  if ((await dialogTitle(page)) === 'Rotinas') return;
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Rotinas', exact: true }).click();
  await waitFor(async () => (await dialogTitle(page)) === 'Rotinas', 'routines dialog');
}
async function closeDialog(page) {
  if ((await dialog(page).count()) === 0) return;
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog(page).count()) === 0, 'dialog closed');
}
/** The switch of one routine: clicked, then waited on the file (main's answer). */
async function enableRoutine(page, name, id) {
  await openRoutines(page);
  const sw = dialog(page).getByRole('checkbox', { name: `Ligada: ${name}`, exact: true });
  await sw.click();
  await waitFor(() => readRoutines().routines.find((r) => r.id === id)?.enabled === true, `${id} enabled`);
  // the file and routines_state travel separately: the dialog must show main's answer (on, no longer held) too
  await waitFor(async () => (await sw.isChecked()) && (await sw.isEnabled()), `${id} switch shows main's answer`);
  await closeDialog(page);
}
/** "Executar agora" for one routine; resolves when a new voice_routine row landed. */
async function runNow(page, name) {
  const before = routineRows().length;
  await openRoutines(page);
  await button(page, `Executar agora: ${name}`).click();
  const row = await reached(() => (routineRows().length > before ? routineRows().at(-1) : false), `${name} ran`, 30_000);
  await closeDialog(page);
  return row;
}
const asleep = (app, timeoutMs = 25_000) => reached(async () => (await phase(app)) === 'sleeping', 'voice asleep', timeoutMs);
const pendingRequests = async (page) => {
  const r = await request(page, { type: 'list_brain_requests' });
  return r.ok ? r.result : [];
};
const autonomyGlobal = async (page) => (await request(page, { type: 'get_autonomy' })).result?.global;

let app;
let exitCode = 0;
const t0 = Date.now();
try {
  app = await launch();
  const page = await canvasWindow(app);
  await connected(page);
  log('connected');
  await watchAudio(app);
  await watchPhases(app);
  await watchBrain(page);
  check('the TEST ONLY voice hook is installed (fake gate on a temporary data dir)', (await voiceState(app)) !== undefined);

  // ---- 1. the sample: created disabled on the first load; the three ready routines are offered, none added ----
  {
    const file = await reached(() => fs.existsSync(routinesFile) && readRoutines(), 'routines.json', 10_000);
    check('routines.json is created in the profile with the one sample, disabled', !!file && file.version === 1 && file.routines.map((r) => `${r.id}:${r.enabled}`).join(',') === 'tres-palmas:false', JSON.stringify(file?.routines?.map((r) => r.id)));
    await openRoutines(page);
    const items = dialog(page).getByRole('listitem');
    check('the Rotinas dialog lists the sample with its trigger in words', (await items.count()) === 1 && (await items.allInnerTexts()).join(' ').includes('três palmas'), (await items.allInnerTexts()).join(' | '));
    check('its switch is off', !(await dialog(page).getByRole('checkbox', { name: 'Ligada: Três palmas', exact: true }).isChecked()));
    check('"Prontas" offers Bom dia, Boa tarde and Boa noite, one button each', (await Promise.all(['Bom dia', 'Boa tarde', 'Boa noite'].map((n) => button(page, `Adicionar: ${n}`).count()))).join() === '1,1,1');
    await shot(page, '3r-list.png');
    await dialog(page).getByRole('region', { name: 'Rotinas prontas' }).scrollIntoViewIfNeeded();
    await shot(page, '3r-ready.png');
    await closeDialog(page);
  }

  // ---- 2. the voice on (Voz dialog), then three claps with no routine enabled: nothing at all ----
  {
    await page.getByRole('button', { name: 'Abrir voz' }).click();
    await waitFor(async () => (await dialogTitle(page)) === 'Voz', 'voice dialog');
    await dialog(page).getByRole('checkbox', { name: 'Voz ligada' }).click();
    const on = await reached(async () => {
      const s = await voiceState(app);
      return s?.enabled && s.phase === 'sleeping' && s.mic === 'watching' && (await audioCounts(app)).ready > 0;
    }, 'voice on', 20_000);
    check('the voice is on (fake engines ready, hidden window ready)', !!on);
    await dialog(page).getByRole('tab', { name: 'Chamar' }).click();
    check('the Voz dialog has a "Rotinas…" button', (await button(page, 'Rotinas…').count()) === 1);
    await closeDialog(page);
    await sleep(1000);
    const before = { c: await audioCounts(app), lines: spokenLines(), rows: routineRows().length };
    await inject(app, claps3());
    await sleep(5000);
    const after = { c: await audioCounts(app), lines: spokenLines(), rows: routineRows().length, phase: await phase(app) };
    check(
      'three claps with no claps3 routine enabled: no wake, nothing spoken, no routine, no turn (the detector is not in triple mode)',
      after.c.wake === before.c.wake && after.c.pcm === before.c.pcm && after.lines === before.lines && after.rows === before.rows && after.phase === 'sleeping',
      JSON.stringify({ before, after }),
    );
  }

  // ---- 3. "Três palmas" enabled → three claps: speak + briefing, never a turn ----
  {
    await enableRoutine(page, 'Três palmas', 'tres-palmas');
    await sleep(800); // config.claps3 reaches the worklet
    await resetPhases(app);
    const before = { c: await audioCounts(app), lines: spokenLines() };
    await inject(app, claps3());
    const spoken = await reached(() => spokenLines() >= before.lines + 2, 'speak + briefing spoken', 20_000);
    check('three claps run the routine: "Pois não." and the briefing are spoken (two Piper lines)', !!spoken, `${spokenLines() - before.lines} line(s)`);
    const row = await reached(() => routineRows().find((d) => d.trigger === 'claps3'), 'voice_routine claps3', 10_000);
    check('…audited as voice_routine {trigger: claps3, actions: 2, ok: true}', JSON.stringify(row) === JSON.stringify({ trigger: 'claps3', actions: 2, ok: true }), JSON.stringify(row));
    const c = await audioCounts(app);
    check('the audio window reported wake {claps: 3} and no PCM left it (no turn)', c.wake3 === before.c.wake3 + 1 && c.pcm === before.c.pcm, JSON.stringify(c));
    check('…audited as voice_wake {by: clap, claps: 3}', rowsOf('voice_wake').some((r) => r.d?.by === 'clap' && r.d?.claps === 3 && r.d?.ignored === undefined));
    await asleep(app);
    const seen = await phases(app);
    check('the voice never went "listening" for the routine', !seen.includes('listening'), JSON.stringify(seen));
    // informative only (too fast to catch reliably; the render is covered by the island unit test): not a check
    log('info: [data-ui="routine"] on screen after the run:', await page.locator('[data-ui="routine"]').count());
    // control: two claps still open a turn (triple mode did not break the double)
    transcript('parar');
    await resetPhases(app);
    await inject(app, turnAudio());
    const turn = await reached(async () => (await phases(app)).includes('listening'), 'double clap turn', 15_000);
    check('control: two claps still open a turn in triple mode', !!turn);
    await asleep(app);
  }

  // ---- 4. the ready "Bom dia": added from "Prontas", fired by "bom dia" without the name, never reaching the brain ----
  {
    const world = (what) => appLog.filter((l) => l.includes(`TEST ONLY: routine ${what}"`));
    await openRoutines(page);
    await button(page, 'Adicionar: Bom dia').click();
    const made = await reached(() => readRoutines().routines.find((r) => r.id === 'rotina-bom-dia'), 'ready bom dia created', 10_000);
    check('"Adicionar" creates the ready Bom dia, switched off', made?.enabled === false && made.actions.map((a) => a.kind).join(',') === 'music,greet,open_sites,news,briefing', JSON.stringify(made));
    check('…and opens it in the editor', !!(await reached(async () => (await dialog(page).getByRole('heading', { name: 'Editar rotina', exact: true }).count()) === 1, 'editor', 10_000)));

    // the music picker, three ways (the search answers from the fake Spotify: nothing is asked of the real one)
    await field(page, 'Música da lista da ação 1').selectOption('4LhxdvP3lfgH3ciOyO1BX1');
    check('picking from the list names the chosen song', (await dialog(page).getByText('Música escolhida: Aquarela (Toquinho)').count()) === 1);
    await field(page, 'Link do Spotify da ação 1').fill('https://open.spotify.com/track/2UsFMuIbk6vnb12qj571jO?si=x');
    check('a pasted link keeps the typed link in the field', (await field(page, 'Link do Spotify da ação 1').inputValue()).startsWith('https://open.spotify.com/track/'));
    await field(page, 'Nome da música da ação 1').fill('aquarela');
    await button(page, 'Buscar no Spotify da ação 1').click();
    const result = button(page, 'Aquarela (Toquinho)');
    check('searching by name shows the result', !!(await reached(async () => (await result.count()) === 1, 'search result', 10_000)));
    await result.scrollIntoViewIfNeeded();
    await shot(page, '3r-music.png');
    await result.click();
    await button(page, 'Salvar').click();
    check('the chosen track id is what is saved', !!(await reached(() => readRoutines().routines.find((r) => r.id === 'rotina-bom-dia')?.actions[0]?.track === '4LhxdvP3lfgH3ciOyO1BX1', 'track saved', 10_000)));
    check('the searched text is in no log line and no audit row', !appLog.some((l) => /query|"aquarela"/i.test(l)) && !auditRows().some((r) => r.detail.toLowerCase().includes('aquarela')));
    await closeDialog(page);

    await enableRoutine(page, 'Bom dia', 'rotina-bom-dia');
    await sleep(800);
    transcript('bom dia');
    await openPanel(page);
    const before = { lines: spokenLines(), rows: routineRows().length, turns: rowsOf('voice_turn').length, user: (await userLines(page)).length, brain: await brainPushes(page), music: world('music').length, sites: world('site').length };
    await inject(app, turnAudio());
    const row = await reached(() => (routineRows().length > before.rows ? routineRows().at(-1) : false), 'voice_routine phrase', 60_000);
    check('"bom dia", without the name, runs the routine: voice_routine {trigger: phrase, actions: 5, ok: true}', JSON.stringify(row) === JSON.stringify({ trigger: 'phrase', actions: 5, ok: true }), JSON.stringify(row));
    check('…the music and the two sites (on the fake world)', world('music').length === before.music + 1 && world('site').length === before.sites + 2, JSON.stringify(world('site')));
    check('…the greeting, the news and the day are spoken', !!(await reached(() => spokenLines() >= before.lines + 4, 'spoken', 20_000)), `${spokenLines() - before.lines} line(s)`);
    check('…the turn itself is audited by its length (voice_turn)', rowsOf('voice_turn').length > before.turns && rowsOf('voice_turn').at(-1).d?.chars === 'bom dia'.length);
    await asleep(app);
    await sleep(1500);
    const lines = await userLines(page);
    const brain = await brainPushes(page);
    check(
      'nothing went to the brain: no user line in the conversation, no brain_* push (no brain_message, no brain_status)',
      lines.length === before.user && !lines.some((t) => /bom dia/i.test(t)) && brain === before.brain,
      JSON.stringify({ lines, brain: [before.brain, brain] }),
    );
    await shot(page, '3r-phrase.png');
  }

  // ---- 4b. Boa tarde and Boa noite, run by hand: the recap is composed by the app, Boa noite opens no site ----
  {
    const world = (what) => appLog.filter((l) => l.includes(`TEST ONLY: routine ${what}"`));
    for (const [name, id, sites] of [['Boa tarde', 'rotina-boa-tarde', 0], ['Boa noite', 'rotina-boa-noite', 0]]) {
      await openRoutines(page);
      await button(page, `Adicionar: ${name}`).click();
      await waitFor(() => readRoutines().routines.some((r) => r.id === id), `${id} created`);
      await closeDialog(page);
      const before = { lines: spokenLines(), sites: world('site').length, brain: await brainPushes(page) };
      const row = await runNow(page, name);
      check(`${name} runs to the end`, row?.ok === true && row.trigger === 'manual', JSON.stringify(row));
      const spoke = await reached(() => spokenLines() >= before.lines + 3, `${name} spoken`, 30_000);
      check(`…speaks its lines, opens ${sites} site(s), sends nothing to the brain`, !!spoke && world('site').length === before.sites + sites && (await brainPushes(page)) === before.brain, `${spokenLines() - before.lines} line(s)`);
      await asleep(app);
    }
  }

  // ---- 5. a routine from the editor: lower_autonomy equal → no-op; raised → refused; brain_say destructive → pending ----
  {
    const reg = await registerProject(app, page, projectDir);
    check('project registered (for the destructive brain_say)', reg.ok === true, JSON.stringify(reg.error ?? ''));
    check(`the global autonomy starts at the shipped default (${DEFAULT_AUTONOMY})`, (await autonomyGlobal(page)) === DEFAULT_AUTONOMY);
    await openRoutines(page);
    await button(page, 'Nova rotina').click();
    await field(page, 'Nome').fill('Teste');
    await field(page, 'Gatilho').selectOption('start');
    await field(page, 'Ação 1').selectOption('lower_autonomy');
    await field(page, 'Nível da ação 1').selectOption(DEFAULT_AUTONOMY);
    await button(page, 'Salvar').click();
    const saved = await reached(() => readRoutines().routines.find((r) => r.id === 'rotina-1'), 'routine saved', 10_000);
    check('the editor saves a new routine (start → lower_autonomy at the default level, on: "Ligada" starts checked)', !!saved && saved.enabled === true && saved.actions[0]?.kind === 'lower_autonomy' && saved.actions[0]?.level === DEFAULT_AUTONOMY, JSON.stringify(saved));
    await shot(page, '3r-editor.png');
    const changedBefore = rowsOf('autonomy_changed').length;
    const row1 = await runNow(page, 'Teste');
    check('Executar agora: lower_autonomy equal to the global is a no-op, audited ok (manual)', JSON.stringify(row1) === JSON.stringify({ trigger: 'manual', actions: 1, ok: true }), JSON.stringify(row1));
    check('…nothing changed in the autonomy (no autonomy_changed row; still the default)', rowsOf('autonomy_changed').length === changedBefore && (await autonomyGlobal(page)) === DEFAULT_AUTONOMY);
    // raise attempt
    await openRoutines(page);
    await button(page, 'Editar: Teste').click();
    await field(page, 'Nível da ação 1').selectOption('autonomo_total');
    await button(page, 'Salvar').click();
    await waitFor(() => readRoutines().routines.find((r) => r.id === 'rotina-1')?.actions[0]?.level === 'autonomo_total', 'raised saved');
    const row2 = await runNow(page, 'Teste');
    check('a lower_autonomy above the global is refused before any send: {ok: false, failedAt: 0, code: autonomy_raise}', JSON.stringify(row2) === JSON.stringify({ trigger: 'manual', actions: 1, ok: false, failedAt: 0, code: 'autonomy_raise' }), JSON.stringify(row2));
    check('…the autonomy is intact (still the default; no autonomy_changed, no autonomy_raised)', (await autonomyGlobal(page)) === DEFAULT_AUTONOMY && rowsOf('autonomy_changed').length === changedBefore && rowsOf('autonomy_raised').length === 0);
    // destructive brain_say
    await openRoutines(page);
    await button(page, 'Editar: Teste').click();
    await field(page, 'Ação 1').selectOption('brain_say');
    await field(page, 'Texto da ação 1').fill(`no shell: ${DELETE} @ ${projectDir}`);
    await button(page, 'Salvar').click();
    await waitFor(() => readRoutines().routines.find((r) => r.id === 'rotina-1')?.actions[0]?.kind === 'brain_say', 'brain_say saved');
    const confirmsBefore = rowsOf('typed_confirmation').length;
    const brainBefore = await brainPushes(page);
    const row3 = await runNow(page, 'Teste');
    check('brain_say runs through brain_say {origin: voice}: the routine is ok', JSON.stringify(row3) === JSON.stringify({ trigger: 'manual', actions: 1, ok: true }), JSON.stringify(row3));
    const destructive = await reached(async () => (await pendingRequests(page)).find((r) => r.risk?.kind === 'destructive'), 'destructive request', 30_000);
    check('the scripted brain asks for the destructive command and it stays PENDING (a routine never confirms)', !!destructive, JSON.stringify(destructive?.risk ?? null));
    check('(control for the "nothing to the brain" check) the routine brain_say produced brain_* pushes', (await brainPushes(page)) > brainBefore, `${brainBefore} → ${await brainPushes(page)}`);
    await sleep(2000);
    check('…still pending, the folder is still there, no typed_confirmation row', (await pendingRequests(page)).some((r) => r.id === destructive?.id) && fs.existsSync(path.join(victim, 'a.txt')) && rowsOf('typed_confirmation').length === confirmsBefore);
    await shot(page, '3r-pending.png');
    if (destructive) await request(page, { type: 'brain_confirm', requestId: destructive.id, approve: false });
    check('declined by click: the folder is still there', fs.existsSync(path.join(victim, 'a.txt')));
    await asleep(app);
  }

  // ---- 5b. a routine never confirms nor refuses: a brain_say "confirmo N" on a NON-risk pending request is refused ----
  {
    const typed = await request(page, { type: 'brain_say', text: `no shell: echo ok @ ${projectDir}` });
    check('(setup) a typed brain_say reaches the scripted brain', typed.ok === true, JSON.stringify(typed.error ?? ''));
    const plain = await reached(async () => (await pendingRequests(page)).find((r) => r.risk === undefined), 'non-risk request', 30_000);
    check('the scripted brain asks for a request WITHOUT risk (one a spoken "confirmo N" would apply)', !!plain && plain.risk === undefined, JSON.stringify(plain ? { number: plain.number, risk: plain.risk } : null));
    const n = plain?.number ?? 1;
    const confirmsBefore = rowsOf('typed_confirmation').length;
    const fileBefore = JSON.stringify(readRoutines());
    // the editor refuses the text with the fixed label; nothing reaches main
    await openRoutines(page);
    await button(page, 'Editar: Teste').click();
    await field(page, 'Texto da ação 1').fill(`confirmo ${n}`);
    await button(page, 'Salvar').click();
    const alert = await reached(async () => (await dialog(page).getByRole('alert').count()) > 0 && (await dialog(page).getByRole('alert').innerText()), 'editor refusal', 10_000);
    check('the editor refuses a brain_say "confirmo N" with the fixed label', alert === BRAIN_SAY_RESERVED_LABEL, JSON.stringify(alert));
    await shot(page, '3r-confirm-refused.png');
    await closeDialog(page);
    // a direct routines_set (past the editor) is refused by main too; the same message with a harmless text is saved (control)
    const direct = (text) => ({ id: 'confirma', name: 'Confirma', enabled: false, trigger: { kind: 'daily', hour: 3, minute: 0 }, actions: [{ kind: 'brain_say', text }] });
    for (const text of [`confirmo ${n}`, `Recuso #${n}`, `  CONFIRMO ${n}`]) await page.evaluate((r) => window.jarbas.send({ type: 'routines_set', routine: r }), direct(text));
    await page.evaluate(() => window.jarbas.send({ type: 'routines_run', id: 'confirma' }));
    await sleep(1500);
    check('a direct routines_set with a confirmo/recuso brain_say is refused by main: routines.json unchanged', JSON.stringify(readRoutines()) === fileBefore);
    await page.evaluate((r) => window.jarbas.send({ type: 'routines_set', routine: r }), direct('resuma o dia'));
    const control = await reached(() => readRoutines().routines.find((r) => r.id === 'confirma'), 'control saved', 10_000);
    check('(control) the same routine with a harmless brain_say is saved', !!control);
    await page.evaluate(() => window.jarbas.send({ type: 'routines_delete', id: 'confirma' }));
    await waitFor(() => !readRoutines().routines.some((r) => r.id === 'confirma'), 'control deleted');
    await sleep(1500);
    const still = await pendingRequests(page);
    check('…the non-risk request is still PENDING and no typed_confirmation row was written', !!plain && still.some((r) => r.id === plain.id) && rowsOf('typed_confirmation').length === confirmsBefore, JSON.stringify(still.map((r) => r.number)));
    if (plain) await request(page, { type: 'brain_confirm', requestId: plain.id, approve: false });
    await asleep(app);
  }

  // ---- 5c. Modo Jarvis (fake gate: no music, browser or network; main logs what it would do) ----
  {
    // only what happens from here on: the ready routines above used the fake world too
    const all = (what) => appLog.filter((l) => l.includes(`TEST ONLY: routine ${what}"`));
    const seen = { music: all('music').length, site: all('site').length, 'music paused': all('music paused').length };
    const world = (what) => all(what).slice(seen[what]);
    // the sample already ran in this suite, so it would keep the three claps: a user without it gets them
    await page.evaluate(() => window.jarbas.send({ type: 'routines_delete', id: 'tres-palmas' }));
    await waitFor(() => !readRoutines().routines.some((r) => r.id === 'tres-palmas'), 'sample deleted').catch((e) => {
      log('routines.json:', JSON.stringify(readRoutines().routines.map((r) => r.id)), appLog.filter((l) => /routine/i.test(l)).slice(-15).join('\n'));
      throw e;
    });
    await openRoutines(page);
    await button(page, 'Criar Modo Jarvis').click();
    const made = await reached(() => readRoutines().routines.find((r) => r.id === 'modo-jarvis'), 'modo-jarvis created', 10_000);
    check('the "Criar Modo Jarvis" button creates the ready-made routine, off, with the three claps', made?.enabled === false && made.trigger.kind === 'claps3' && made.actions.map((a) => a.kind).join(',') === 'music,greet,open_sites,news,briefing', JSON.stringify(made));
    const opened = await reached(async () => (await dialog(page).getByRole('heading', { name: 'Editar rotina', exact: true }).count()) === 1, 'jarvis editor', 10_000);
    check('…and opens it in the editor, with "Ligada" off', !!opened && !(await dialog(page).getByRole('checkbox', { name: 'Ligada', exact: true }).isChecked()));
    await shot(page, '3r-jarvis.png');
    await closeDialog(page);
    await enableRoutine(page, 'Modo Jarvis', 'modo-jarvis');
    await sleep(800);
    await asleep(app);
    const before = { lines: spokenLines(), rows: routineRows().length };
    await inject(app, claps3());
    const row = await reached(() => (routineRows().length > before.rows ? routineRows().at(-1) : false), 'modo-jarvis ran', 30_000);
    check('three claps run it to the end', JSON.stringify(row) === JSON.stringify({ trigger: 'claps3', actions: 5, ok: true }), JSON.stringify(row));
    // the row is read from the database; the app's log arrives through a pipe, later on a busy PC
    await reached(() => world('site').length >= 3, 'the log of the three sites', 10_000);
    check('…the music, then the three sites in order', world('music').length === 1 && world('site').map((l) => JSON.parse(l).url).join(' ') === 'https://endtimes.live/ https://jornalbitcoin.com.br/ https://gasnow.tools/', JSON.stringify(world('site')));
    check('…and the greeting, the two lines of news and the day are spoken', !!(await reached(() => spokenLines() >= before.lines + 4, 'spoken', 20_000)), `${spokenLines() - before.lines} line(s)`);
    await asleep(app);
    // "Parar" in the middle of the music
    const stopBefore = { lines: spokenLines(), rows: routineRows().length, sites: world('site').length };
    await openRoutines(page);
    await button(page, 'Executar agora: Modo Jarvis').click();
    await button(page, 'Parar').click();
    const stopped = await reached(() => (routineRows().length > stopBefore.rows ? routineRows().at(-1) : false), 'stopped', 10_000);
    check('"Parar" during the music: it pauses and the routine ends there', JSON.stringify(stopped) === JSON.stringify({ trigger: 'manual', actions: 5, ok: false, failedAt: 0, code: 'stopped' }) && world('music paused').length === 1, JSON.stringify(stopped));
    await sleep(3500);
    check('…nothing is spoken and no site opens after it', spokenLines() === stopBefore.lines && world('site').length === stopBefore.sites);
    await closeDialog(page);
  }

  log("info: routines save failures in the app log:", appLog.filter((l) => l.includes("routines: save failed")));

  // ---- 6. the audit holds codes only ----
  {
    const rows = routineRows();
    const KEYS = new Set(['trigger', 'actions', 'ok', 'failedAt', 'code']);
    const TRIGGERS = ['phrase', 'claps3', 'daily', 'start', 'manual'];
    const CODES = ['voice_off', 'autonomy_raise', 'project_unknown', 'task_unknown', 'send_failed', 'speak_failed', 'timeout', 'skipped_busy', 'briefing_partial', 'confirm_refused', 'stopped'];
    const bad = rows.filter((d) => !d || Object.keys(d).some((k) => !KEYS.has(k)) || !TRIGGERS.includes(d.trigger) || !Number.isInteger(d.actions) || typeof d.ok !== 'boolean' || (d.code !== undefined && !CODES.includes(d.code)) || (d.failedAt !== undefined && !Number.isInteger(d.failedAt)));
    check('every voice_routine row has only trigger/actions/ok/failedAt/code with enum codes and counters', rows.length >= 5 && bad.length === 0, JSON.stringify(bad));
    const words = ['bom dia', 'pois não', 'pois nao', 'três palmas', 'tres palmas', 'teste', 'remove-item', 'rm -rf', 'resuma', 'jarbas', 'manchete', 'endtimes'];
    const leaky = auditRows().filter((r) => r.action.startsWith('voice_') && words.some((w) => r.detail.toLowerCase().includes(w)));
    check('no voice_* row carries a routine name, phrase or text', leaky.length === 0, JSON.stringify(leaky.map((r) => `${r.action} ${r.detail}`)));
    check('voice_wake rows: by + optional claps/ignored only', rowsOf('voice_wake').every((r) => Object.keys(r.d ?? {}).every((k) => ['by', 'claps', 'ignored'].includes(k))));
  }
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  try {
    const page = app?.windows()[0];
    if (page) await shot(page, '3r-final.png').catch(() => {});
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
  const audio = [...audioUnder(dataDir), ...audioUnder(home)];
  check('no audio file anywhere under the data dir or the temporary home after the run', audio.length === 0, audio.join(','));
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
