// End-to-end check of the hidden audio window (Plan 3B Task 7) on the BUILT page, preload and worklet, in real
// Electron, with injected audio (source 'inject': getUserMedia is never called, no real microphone).
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/audio-check.mjs
//
// Run with plain node, this file relaunches itself inside Electron as a minimal main process that builds the window
// exactly like src/main/voice/audio-window.ts does (hidden, sandboxed, its own in-memory session with the audio CSP,
// backgroundThrottling off), then checks: hello → models → ready {wake}; nothing else crosses while idle (no mic
// level); two injected claps → wake {by: clap}; the "Jarbas" fixture → one word wake, "jacaré" → none; NO pcm while
// capture is off; capture on → continuous 512-sample pcm frames with a probability, the first within 3 s; capture off →
// pcm stops; Plan 3B.1: meter on → level {db} ≤ 4/s, meter off → none; record 1000 → exactly one `recorded` of 16 000
// Int16 samples (no turn pcm); two at once → busy; 5000 ms → dropped by the strict schema; during a turn → refused
// {turn}; a turn opened mid-clip → {interrupted}; muted → {muted} and no level; mute → the same claps wake nothing (graph stopped); no permission was ever requested; the page
// requested only audio.html, its script and the worklet (the ORT .wasm comes as bytes from main, never fetched).
// The userData dir is temporary (never the real %APPDATA%). Not part of `pnpm test`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');

if (!process.versions.electron) {
  const require = createRequire(import.meta.url);
  const electronPath = require('electron');
  // the temporary userData dir is created and removed here (Electron keeps it locked until it exits)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-audio-'));
  // piped, not inherited: on Windows Electron's console output is lost on an inherited console
  const r = spawnSync(electronPath, [fileURLToPath(import.meta.url)], { cwd: appDir, encoding: 'utf8', timeout: 120_000, env: { ...process.env, JARBAS_E2E_AUDIO_TMP: tmp } });
  process.stdout.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  if (r.error) console.error('[e2e:audio]', r.error.message);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(r.status ?? 1);
}

const { BrowserWindow, app, ipcMain, session } = await import('electron');

// the built page's meta CSP, which config.test.ts pins to AUDIO_CSP: the same policy as the header main sets
const builtHtml = fs.readFileSync(path.join(appDir, 'out/renderer/audio.html'), 'utf8');
const AUDIO_CSP = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(builtHtml)?.[1];
if (!AUDIO_CSP || !AUDIO_CSP.includes("worker-src 'none'")) {
  console.error('[e2e:audio] could not read the audio CSP from out/renderer/audio.html (build first)');
  process.exit(1);
}
const tmp = process.env.JARBAS_E2E_AUDIO_TMP;
if (!tmp || !path.resolve(tmp).startsWith(path.resolve(os.tmpdir()))) {
  console.error('[e2e:audio] run it with node (it creates its temporary userData dir)');
  process.exit(1);
}
app.setPath('userData', path.join(tmp, 'user'));
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.enableSandbox();

const log = (...a) => console.log('[e2e:audio]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  log(ok ? 'OK  ' : 'FAIL', name, detail);
};
async function waitFor(fn, what, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

const msgs = []; // { at, m }
const of = (type) => msgs.filter((x) => x.m.type === type);
const permissionRequests = [];
const requested = [];
let exitCode = 0;

// not a top-level await: Electron emits `ready` only after the ESM main module has finished evaluating
void app.whenReady().then(run);

async function run() {
try {
  const s = session.fromPartition('jarbas-voice');
  s.setPermissionRequestHandler((_wc, permission, cb) => {
    permissionRequests.push(permission);
    cb(false);
  });
  s.setPermissionCheckHandler(() => false);
  s.webRequest.onHeadersReceived((d, cb) => cb({ responseHeaders: { ...d.responseHeaders, 'Content-Security-Policy': [AUDIO_CSP] } }));
  // every request the page makes (it should load only its html, its script and the worklet: never the .wasm)
  s.webRequest.onBeforeRequest((d, cb) => {
    requested.push(d.url);
    cb({ cancel: false });
  });
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(appDir, 'out/preload/audio.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      partition: 'jarbas-voice',
    },
  });
  win.webContents.on('console-message', (e) => log('page console:', e.message));
  const send = (m) => win.webContents.send('jarbas:audio:m2a', m);
  const config = { type: 'config', capture: false, muted: false, wakeWord: true, claps: true, wakeSensitivity: 0.5, clapSensitivity: 0.5, inputDeviceId: null, outputDeviceId: null, source: 'inject', epoch: 0 };
  ipcMain.on('jarbas:audio:a2m', (_e, m) => {
    msgs.push({ at: Date.now(), m });
    if (m.type === 'hello') {
      const require = createRequire(import.meta.url);
      send({
        type: 'models',
        ortWasm: new Uint8Array(fs.readFileSync(require.resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm'))),
        vad: new Uint8Array(fs.readFileSync(path.join(appDir, 'resources/voice/silero_vad.onnx'))),
        // the wake-word stage: openWakeWord features + the trained jarbas.onnx (main hash-checks these in the app)
        mel: new Uint8Array(fs.readFileSync(path.join(appDir, 'resources/voice/melspectrogram.onnx'))),
        embedding: new Uint8Array(fs.readFileSync(path.join(appDir, 'resources/voice/embedding_model.onnx'))),
        wake: new Uint8Array(fs.readFileSync(path.join(appDir, 'resources/voice/jarbas.onnx'))),
      });
      send(config);
    }
  });
  await win.loadFile(path.join(appDir, 'out/renderer/audio.html'));

  await waitFor(() => of('ready').length || of('error').length, 'ready', 20_000);
  check('models loaded in WASM: ready {wake: true} (no other key)', of('ready').some((x) => x.m.wake === true && Object.keys(x.m).sort().join() === 'type,wake'), JSON.stringify(of('error').map((x) => x.m)));

  await sleep(2000); // the background model settles on the −60 dBFS floor
  check('outside a turn nothing but events crosses (no mic-level messages)', msgs.every((x) => ['hello', 'ready'].includes(x.m.type)), [...new Set(msgs.map((x) => x.m.type))].join(','));

  // two claps 300 ms apart (40 ms of decaying noise each), injected over the floor
  const sr = 16_000;
  const claps = new Float32Array(sr * 2);
  let seed = 3;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296) * 2 - 1;
  for (const at of [0.2, 0.5]) for (let i = 0; i < 0.04 * sr; i++) claps[Math.round(at * sr) + i] = rnd() * 0.8 * Math.exp(-i / (0.006 * sr));
  send({ type: 'inject', samples: claps });
  await waitFor(() => of('wake').length, 'clap wake', 5000).catch(() => {});
  const w = of('wake')[0]?.m;
  check('two injected claps → wake {by: clap, peakDb, outputDb}', w?.by === 'clap' && w.peakDb > -30 && w.outputDb === -120, JSON.stringify(w));

  // the wake word on Task 12's held-out fixtures (16 kHz PCM16 WAVs), through the real worklet → VAD → wake pipeline
  const wav = (name) => {
    const b = fs.readFileSync(path.join(appDir, '../../tools/wakeword/fixtures', name));
    let off = 12;
    while (off + 8 <= b.length) {
      const size = b.readUInt32LE(off + 4);
      if (b.toString('ascii', off, off + 4) === 'data') {
        const out = new Float32Array(size / 2);
        for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(off + 8 + i * 2) / 32768;
        return out;
      }
      off += 8 + size + (size % 2);
    }
    throw new Error(`${name}: no data chunk`);
  };
  const wordWakes = (since) => of('wake').filter((x) => x.at >= since && x.m.by === 'word');
  await sleep(2500); // past the clap detector's cooldown
  const tj = Date.now();
  send({ type: 'inject', samples: wav('jarbas-sample.wav') });
  await waitFor(() => wordWakes(tj).length, 'word wake', 6000).catch(() => {});
  const ww = wordWakes(tj)[0];
  // peakDb: the word's loudest speech frame (prob ≥ 0.5), not the post-roll's silence
  check('"Jarbas" fixture → wake {by: word}, peakDb > -40 dBFS', !!ww && ww.m.peakDb > -40 && ww.m.outputDb === -120, ww ? `${ww.at - tj} ms after the inject, ${JSON.stringify(ww.m)}` : 'no word wake');
  await sleep(1500);
  check('…exactly one wake for one "Jarbas" (two scores in a row, then the refractory period)', wordWakes(tj).length === 1, `${wordWakes(tj).length}`);
  await sleep(1500); // the 2 s refractory period is over
  const tn = Date.now();
  send({ type: 'inject', samples: wav('jacare-sample.wav') });
  await sleep(4000);
  check('"jacaré" fixture → no wake', of('wake').filter((x) => x.at >= tn).length === 0, JSON.stringify(of('wake').filter((x) => x.at >= tn).map((x) => x.m)));

  check('no PCM crossed while capture was off', of('pcm').length === 0, `${of('pcm').length} pcm`);

  const t0 = Date.now();
  send({ ...config, capture: true });
  await waitFor(() => of('pcm').length, 'first pcm frame', 3000);
  const firstMs = of('pcm')[0].at - t0;
  check('capture on: first pcm frame within 3 s', firstMs <= 3000, `${firstMs} ms`);
  await sleep(1000);
  const pcm = of('pcm');
  const okShape = pcm.every((x) => x.m.samples instanceof Uint8Array || ArrayBuffer.isView(x.m.samples)) && pcm.every((x) => x.m.samples.length === 512 && x.m.prob >= 0 && x.m.prob <= 1);
  check('continuous 512-sample frames with a probability (~31/s)', okShape && pcm.length >= 25, `${pcm.length} frames, probs ${[...new Set(pcm.map((x) => x.m.prob.toFixed(2)))].slice(0, 5).join(',')}`);

  send({ ...config, capture: false });
  await sleep(300);
  const n = of('pcm').length;
  await sleep(1000);
  check('capture off: pcm stops', of('pcm').length === n, `${of('pcm').length - n} after stop`);

  // Plan 3B.1: the assistant's level meter (step ②) — numbers only, ≤ 4/s, only while on
  const since = (type, t) => msgs.filter((x) => x.m.type === type && x.at >= t);
  const tl = Date.now();
  send({ type: 'meter', on: true });
  await sleep(2000);
  const levels = since('level', tl);
  check(
    'meter on → level {db} arrive, ≤ 4/s, a number only',
    levels.length >= 4 && levels.length <= 9 && levels.every((x) => Object.keys(x.m).sort().join() === 'db,type' && Number.isFinite(x.m.db)),
    `${levels.length} levels in 2 s, ${levels.slice(0, 3).map((x) => x.m.db.toFixed(1)).join(',')}`,
  );
  send({ type: 'meter', on: false });
  await sleep(300);
  const toff = Date.now();
  await sleep(1200);
  check('meter off → no level after', since('level', toff).length === 0, `${since('level', toff).length} after off`);

  // Plan 3B.1: record {ms} → exactly one bounded `recorded` (never as turn pcm)
  const pcmBefore = of('pcm').length;
  const tr = Date.now();
  send({ type: 'record', id: 101, ms: 1000 });
  await waitFor(() => since('recorded', tr).length || since('record_failed', tr).length, 'recorded', 4000).catch(() => {});
  await sleep(1500);
  const recs = since('recorded', tr);
  check(
    'record {id 101, 1000 ms} → exactly one recorded {id 101} with 16 000 Int16 samples',
    recs.length === 1 && recs[0].m.id === 101 && recs[0].m.pcm instanceof Int16Array && recs[0].m.pcm.length === 16_000 && Object.keys(recs[0].m).sort().join() === 'id,pcm,type',
    `${recs.length} recorded, ${recs.map((x) => `${x.m.id}:${x.m.pcm?.constructor?.name}(${x.m.pcm?.length})`).join(',')}; failed ${JSON.stringify(since('record_failed', tr).map((x) => x.m))}`,
  );
  check('…and no turn pcm crossed while recording', of('pcm').length === pcmBefore, `${of('pcm').length - pcmBefore} pcm`);

  const tb = Date.now();
  send({ type: 'record', id: 102, ms: 1000 });
  send({ type: 'record', id: 103, ms: 1000 });
  await sleep(1800);
  check(
    'two records at once → recorded {id 102}, record_failed {id 103, busy}',
    JSON.stringify(since('recorded', tb).map((x) => x.m.id)) === '[102]' &&
      JSON.stringify(since('record_failed', tb).map((x) => x.m)) === JSON.stringify([{ type: 'record_failed', id: 103, reason: 'busy' }]),
    `${JSON.stringify(since('recorded', tb).map((x) => x.m.id))} recorded, ${JSON.stringify(since('record_failed', tb).map((x) => x.m))}`,
  );

  // a record over 4 s, or without an id, never reaches the page (the preload's strict schema drops it): no answer
  const tx = Date.now();
  send({ type: 'record', id: 104, ms: 5000 });
  send({ type: 'record', ms: 1000 });
  await sleep(1800);
  check('record 5000 / record without id → dropped by the strict schema (nothing recorded)', since('recorded', tx).length === 0 && since('record_failed', tx).length === 0);

  send({ ...config, capture: true });
  await waitFor(() => of('pcm').length > pcmBefore, 'turn pcm', 3000).catch(() => {});
  const tt = Date.now();
  send({ type: 'record', id: 105, ms: 1000 });
  await sleep(1500);
  check(
    'record during a turn → record_failed {id 105, turn}, no recorded',
    since('recorded', tt).length === 0 && JSON.stringify(since('record_failed', tt).map((x) => x.m)) === JSON.stringify([{ type: 'record_failed', id: 105, reason: 'turn' }]),
    JSON.stringify(since('record_failed', tt).map((x) => x.m)),
  );
  // a turn opening in the middle of a clip loses the clip
  send({ ...config, capture: false });
  await sleep(300);
  const ti = Date.now();
  send({ type: 'record', id: 106, ms: 2000 });
  await sleep(400);
  send({ ...config, capture: true });
  await sleep(4500); // past the clip's own ms + 2 s deadline: still one answer only
  check(
    'a turn opened mid-clip → one record_failed {id 106, interrupted}, no recorded',
    since('recorded', ti).length === 0 &&
      JSON.stringify(since('record_failed', ti).map((x) => x.m)) === JSON.stringify([{ type: 'record_failed', id: 106, reason: 'interrupted' }]),
    JSON.stringify(since('record_failed', ti).map((x) => x.m)),
  );
  send({ ...config, capture: false });
  await sleep(300);

  send({ ...config, muted: true });
  await sleep(2500); // past the clap detector's cooldown
  const tm = Date.now();
  // the same two claps that woke it before: with the graph stopped nothing analyses them (inject needs the graph)
  send({ type: 'inject', samples: claps });
  await sleep(1500);
  check('mute stops the capture graph (two claps → no wake)', of('wake').filter((x) => x.at >= tm).length === 0, JSON.stringify(of('wake').filter((x) => x.at >= tm).map((x) => x.m)));
  const tmr = Date.now();
  send({ type: 'meter', on: true });
  send({ type: 'record', id: 107, ms: 1000 });
  await sleep(1500);
  check(
    'muted: record → record_failed {id 107, muted}; meter on → no level',
    since('recorded', tmr).length === 0 &&
      since('level', tmr).length === 0 &&
      JSON.stringify(since('record_failed', tmr).map((x) => x.m)) === JSON.stringify([{ type: 'record_failed', id: 107, reason: 'muted' }]),
    JSON.stringify(msgs.filter((x) => x.at >= tmr).map((x) => x.m.type)),
  );
  send({ type: 'meter', on: false });

  check('no permission was requested (inject never calls getUserMedia)', permissionRequests.length === 0, permissionRequests.join(','));
  const names = requested.map((u) => (u.startsWith('file:') ? path.relative(path.join(appDir, 'out/renderer'), fileURLToPath(u)).split(path.sep).join('/') : u));
  // audio.html, its script and the worklet; plus any shared same-origin JS chunk the bundler splits out (today a tiny
  // text-normalisation module, `assets/text-<hash>.js`, shared with the main renderer). Never the .wasm, never a URL
  // outside the app's own out/renderer files (a non-file: URL stays an absolute path/URL here and matches nothing).
  const required = [/^audio\.html$/, /^assets\/audio-[\w-]+\.js$/, /^assets\/capture-worklet-[\w-]+\.js$/];
  const chunk = /^assets\/[\w-]+\.js$/;
  check(
    'requests: only audio.html, its script, the worklet and same-origin JS chunks (the .wasm is never fetched, nothing leaves the app files)',
    names.every((n) => required.some((r) => r.test(n)) || chunk.test(n)) &&
      required.every((r) => names.filter((n) => r.test(n)).length === 1) &&
      !names.some((n) => /wasm/i.test(n)) &&
      requested.every((u) => u.startsWith('file:')),
    names.join(', '),
  );
  check('no audio error reported', of('error').length === 0, JSON.stringify(of('error').map((x) => x.m)));
} catch (e) {
  log('FAIL', e instanceof Error ? e.message : String(e));
  exitCode = 1;
} finally {
  if (results.some((r) => !r.ok)) exitCode = 1;
  log(exitCode === 0 ? 'ALL OK' : 'FAILED', `${results.filter((r) => r.ok).length}/${results.length}`);
  app.exit(exitCode);
}
}
