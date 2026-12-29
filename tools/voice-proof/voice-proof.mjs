#!/usr/bin/env node
/**
 * voice-proof — the REAL acoustic acceptance loop of the voice pipeline (run by hand only; never in CI or tests).
 *
 * Plays PT-BR test phrases through the default speakers (the running Jarbas hears them through the real microphone),
 * waits for each turn and reads the outcome from the real database (read-only): woke by word?, transcript (the user
 * message), outcome, voiceMs/audioMs, whisperMs and the time from the end of the playback to Jarbas's reply. Prints
 * only the test phrases' own text (never Jarbas's answers).
 *
 * Two sets:
 * - `--set recorded --dir <dir>` (primary): natural recordings, `<dir>/<voice>/<NN-name>.wav` (16 kHz mono PCM16),
 *   each played at every `--levels` dB (default −10,0,6). Only the non-session phrases (RECORDED below; default
 *   `--phrases 01,02,03,09,11`): the session phrases would spawn real sessions.
 * - `--set piper` (secondary): the installed Piper synthesizes `Jarbas. <pause> <command>` and `Jarbas, <command>`.
 *
 * Preconditions: Jarbas running (`pnpm desktop`), voice on, wake word on, not muted, phase "sleeping".
 *
 *   node tools/voice-proof/voice-proof.mjs --set recorded --dir <dir> [--voices talis,diego,lu] [--levels -10,0,6]
 *                                          [--phrases 01,02,03,09,11]
 *   node tools/voice-proof/voice-proof.mjs --set piper [--levels 0] [--only 1,3] [--variant pause|run|both]
 *                                          [--voice pt_BR-edresson-low]
 *   common: [--save-dir <dir>] [--dry]
 *
 * Levels scale the WAV (never the system volume). --save-dir keeps the played WAVs. --dry prepares them only.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// node:sqlite is still flagged experimental: its warning would only clutter the table
process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');

const APPDATA = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
const DATA = path.join(APPDATA, 'jarbas');
const VOICE = path.join(DATA, 'voice');
const DB = path.join(DATA, 'jarbas.db');
const STATUS = path.join(VOICE, 'status.json');
const RATE = 16_000;
/**
 * Lead-in of every played file: 1.5 s of faint noise (about −50 dBFS), never digital silence. Measured on this loop: the
 * output device gates digital silence and clips the first ~0.5 s of sound after it — the "Jarbas" at the start was
 * lost even with 1.8 s of silence before it (wake score 0.003), and fully heard after the noise lead-in (0.998).
 */
const LEAD_MS = 1500;
const QUIET_AMPLITUDE = 100; // of 32767: ≈ −50 dBFS

let seed = 12345;
/** "Silence" that keeps the output device open: faint noise (every gap in a played file, the lead-in included). */
function silence(ms) {
  const out = new Int16Array(Math.round((ms * RATE) / 1000));
  for (let i = 0; i < out.length; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    out[i] = Math.round(((seed / 4294967296) * 2 - 1) * QUIET_AMPLITUDE);
  }
  return out;
}
const leadIn = () => silence(LEAD_MS);
/** The same faint noise mixed under a whole clip (no stretch of digital silence anywhere in it). */
function withFloor(pcm) {
  const floor = silence((pcm.length * 1000) / RATE);
  return pcm.map((v, i) => Math.max(-32768, Math.min(32767, v + (floor[i] ?? 0))));
}

/** Piper set: short, non-destructive commands (the expected transcript after the wake word). */
export const COMMANDS = [
  'Que dia é hoje?',
  'Que horas são?',
  'Quantas sessões estão rodando?',
  'Qual é a capital da França?',
  'Quanto é dois mais dois?',
  'Que dia da semana é hoje?',
  'Me conta uma curiosidade curta.',
  'Qual é a cor do céu?',
  'Repete.',
  'Abre uma sessão nova.',
];

/** Recorded set: file prefix → what is said after the wake word ('' = the wake word alone: no message expected). */
export const RECORDED = {
  '01': 'Que dia é hoje?',
  '02': 'Que horas são?',
  '03': 'Quantas sessões estão rodando agora?',
  '09': 'Lembra que o projeto de teste é só para testes.',
  '11': '',
};

function args() {
  const a = process.argv.slice(2);
  const o = {
    set: 'piper',
    dir: undefined,
    voices: undefined,
    phrases: ['01', '02', '03', '09', '11'],
    levels: undefined,
    only: undefined,
    variant: 'both',
    voice: 'pt_BR-edresson-low',
    saveDir: undefined,
    dry: false,
  };
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (k === '--set') o.set = a[++i];
    else if (k === '--dir') o.dir = a[++i];
    else if (k === '--voices') o.voices = a[++i].split(',');
    else if (k === '--phrases') o.phrases = a[++i].split(',');
    else if (k === '--levels') o.levels = a[++i].split(',').map(Number);
    else if (k === '--only') o.only = a[++i].split(',').map(Number);
    else if (k === '--variant') o.variant = a[++i];
    else if (k === '--voice') o.voice = a[++i];
    else if (k === '--save-dir') o.saveDir = a[++i];
    else if (k === '--dry') o.dry = true;
    else throw new Error(`unknown option ${k}`);
  }
  o.levels ??= o.set === 'recorded' ? [-10, 0, 6] : [0];
  if (o.set === 'recorded' && !o.dir) throw new Error('--set recorded needs --dir');
  return o;
}

function piper(text, voice) {
  const dir = path.join(VOICE, 'engines', 'piper', 'piper');
  const exe = path.join(dir, 'piper.exe');
  const model = path.join(VOICE, 'voices', `${voice}.onnx`);
  const r = spawnSync(exe, ['--model', model, '--output-raw'], { cwd: dir, input: Buffer.from(text, 'utf8'), maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`piper failed (${r.status}): ${String(r.stderr).slice(-300)}`);
  return new Int16Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength >> 1).slice();
}

function readWav(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`${file}: not a WAV`);
  let off = 12;
  let fmt;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') fmt = { channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    if (id === 'data') {
      if (!fmt || fmt.channels !== 1 || fmt.rate !== RATE || fmt.bits !== 16) throw new Error(`${file}: expected 16 kHz mono PCM16`);
      const n = Math.min(size, b.length - body) >> 1;
      const out = new Int16Array(n);
      for (let i = 0; i < n; i++) out[i] = b.readInt16LE(body + i * 2);
      return out;
    }
    off = body + size + (size % 2);
  }
  throw new Error(`${file}: no data chunk`);
}


function concat(parts) {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function scale(pcm, db) {
  if (!db) return pcm;
  const g = 10 ** (db / 20);
  return pcm.map((v) => Math.max(-32768, Math.min(32767, Math.round(v * g))));
}

function wav(pcm) {
  const b = Buffer.alloc(44 + pcm.length * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + pcm.length * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24);
  b.writeUInt32LE(RATE * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(pcm.length * 2, 40);
  Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(b, 44);
  return b;
}

function play(file) {
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object System.Media.SoundPlayer '${file.replace(/'/g, "''")}').PlaySync()`], { stdio: 'ignore' });
    ps.on('error', reject);
    ps.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`playback failed (${code})`))));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function status() {
  try {
    return JSON.parse(fs.readFileSync(STATUS, 'utf8'));
  } catch {
    return undefined;
  }
}

async function waitSleeping(maxMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const s = status();
    // 'error' too: a failed turn leaves the phase there until the next wake (the mic still watches)
    if ((s?.phase === 'sleeping' || s?.phase === 'error') && s.mic === 'watching') return true;
    await sleep(250);
  }
  return false;
}

function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/** Folded words, without a leading wake word ("jarbas", "ei jarbas", Whisper's "jarvis"…). */
export function norm(text) {
  const w = String(text)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  // the app's stripWakeWord rule: "j…s/z" within 2 edits of jarbas/jarvis (Jaarbas, Jares, Jervas…)
  const wake = (x) => typeof x === 'string' && /^j.*[sz]$/.test(x) && (distance(x, 'jarbas') <= 2 || distance(x, 'jarvis') <= 2);
  if (['ei', 'e', 'em', 'hey', 'oi', 'ok', 'ola'].includes(w[0]) && wake(w[1])) w.splice(0, 2);
  else if (wake(w[0])) w.splice(0, 1);
  return w.join(' ');
}

function rows(db, since) {
  const audit = db.prepare('select ts, action, detail from audit where ts >= ? order by id').all(since);
  const msgs = db.prepare('select ts, role, text from messages where ts >= ? order by id').all(since);
  return { audit: audit.map((r) => ({ ...r, d: JSON.parse(r.detail) })), msgs };
}

function pick(r) {
  const wake = r.audit.find((a) => a.action === 'voice_wake');
  const turn = r.audit.find((a) => a.action === 'voice_turn');
  const local = r.audit.find((a) => a.action === 'voice_local_command');
  const user = r.msgs.find((m) => m.role === 'user');
  const reply = user && r.msgs.find((m) => m.role === 'jarbas' && m.ts >= user.ts);
  return { wake, turn, local, user, reply };
}

async function trial(db, item, o) {
  if (!(await waitSleeping(60_000))) return { ...item, error: 'not sleeping' };
  const file = path.join(o.out, `${item.id}.wav`);
  const t0 = Date.now();
  await play(file);
  const tEnd = Date.now();
  const deadline = tEnd + 70_000;
  for (;;) {
    await sleep(400);
    const { wake, turn, local, reply } = pick(rows(db, t0));
    if (!wake && Date.now() - tEnd > 4_000) break;
    if (turn && turn.d.outcome !== 'ok') break;
    if (local || reply || Date.now() > deadline) break;
  }
  // the reply's own speech (voice_spoken after the reply): give it a moment to be audited
  await sleep(1500);
  const r = rows(db, t0);
  const { wake, turn, local, user, reply } = pick(r);
  const spoken = r.audit.some((a) => a.action === 'voice_spoken' && (!reply || a.ts >= reply.ts));
  const got = user ? norm(user.text) : local ? norm(local.d.command) : '';
  return {
    ...item,
    woke: wake ? wake.d.by : '-',
    transcript: user ? user.text : local ? `(local: ${local.d.command})` : '',
    // the wake word alone counts only when it woke (and then asked nothing)
    correct: got === norm(item.command) && (item.command !== '' || wake?.d.by === 'word'),
    outcome: turn ? turn.d.outcome : '-',
    voiceMs: turn?.d.voiceMs ?? '-',
    audioMs: turn?.d.audioMs ?? '-',
    whisperMs: turn?.d.whisperMs ?? '-',
    model: turn?.d.model ?? '-',
    replyMs: reply ? reply.ts - tEnd : '-',
    spoken: spoken ? 'yes' : 'no',
  };
}

function prepare(o) {
  const items = [];
  const level = (db) => (db === 0 ? '0' : db > 0 ? `+${db}` : String(db));
  const put = (id, pcm, db, command) => {
    fs.writeFileSync(path.join(o.out, `${id}.wav`), wav(scale(pcm, db)));
    items.push({ id, command });
  };
  if (o.set === 'recorded') {
    const voices = o.voices ?? fs.readdirSync(o.dir).filter((d) => fs.statSync(path.join(o.dir, d)).isDirectory());
    for (const v of voices) {
      for (const ph of o.phrases) {
        if (!(ph in RECORDED)) throw new Error(`phrase ${ph} is not in RECORDED (session phrases are not played here)`);
        const file = fs.readdirSync(path.join(o.dir, v)).find((f) => f.startsWith(`${ph}-`) && f.endsWith('.wav'));
        if (!file) throw new Error(`${v}: no ${ph}-*.wav`);
        // the recordings carry digital silence of their own: the faint noise goes under all of it (see LEAD_MS)
        const pcm = withFloor(concat([leadIn(), readWav(path.join(o.dir, v, file)), silence(400)]));
        for (const db of o.levels) put(`${v}-${ph}@${level(db)}`, pcm, db, RECORDED[ph]);
      }
    }
    return items;
  }
  const variants = o.variant === 'both' ? ['pause', 'run'] : [o.variant];
  const wakePcm = piper('Jarbas.', o.voice);
  COMMANDS.forEach((command, i) => {
    if (o.only && !o.only.includes(i + 1)) return;
    for (const v of variants) {
      // "Jarbas. <pause> <command>" or "Jarbas, <command>" said in one breath
      const pcm =
        v === 'pause'
          ? concat([leadIn(), wakePcm, silence(900), piper(command, o.voice), silence(400)])
          : concat([leadIn(), piper(`Jarbas, ${command.charAt(0).toLowerCase()}${command.slice(1)}`, o.voice), silence(400)]);
      for (const db of o.levels) put(`${String(i + 1).padStart(2, '0')}-${v}@${level(db)}`, pcm, db, command);
    }
  });
  return items;
}

async function main() {
  const o = args();
  // the temp folder is this run's own (mkdtemp): removed when done, even on error. A --save-dir is the user's: kept.
  const tmp = o.saveDir ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-proof-'));
  o.out = o.saveDir ?? tmp;
  try {
    await run(o);
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function run(o) {
  fs.mkdirSync(o.out, { recursive: true });
  const items = prepare(o);
  console.log(`${items.length} phrases in ${o.out} (levels ${o.levels.join(', ')} dB)`);
  if (o.dry) return;
  const db = new DatabaseSync(DB, { readOnly: true });
  const results = [];
  for (const item of items) {
    const res = await trial(db, item, o);
    results.push(res);
    console.log(JSON.stringify(res));
  }
  const W = [16, 5, 44, 3, 8, 8, 8, 10, 8, 6];
  const pad = (s, n) => String(s).slice(0, n).padEnd(n);
  console.log(`\n${['id', 'woke', 'transcript', 'ok', 'outcome', 'voiceMs', 'audioMs', 'whisperMs', 'replyMs', 'spoken'].map((h, i) => pad(h, W[i])).join(' ')}`);
  for (const r of results) {
    const cells = [r.id, r.woke, r.transcript ?? r.error, r.correct ? 'Y' : 'n', r.outcome, r.voiceMs, r.audioMs, r.whisperMs, r.replyMs, r.spoken];
    console.log(cells.map((c, i) => pad(c, W[i])).join(' '));
  }
  const woke = results.filter((r) => r.woke === 'word');
  const correct = woke.filter((r) => r.correct);
  const wms = woke.map((r) => r.whisperMs).filter((v) => typeof v === 'number' && v > 0).sort((a, b) => a - b);
  console.log(`\nwake ${woke.length}/${results.length} · transcript correct ${correct.length}/${woke.length} of woken · whisper median ${wms[wms.length >> 1] ?? '-'} ms · max ${wms.at(-1) ?? '-'} ms`);
}

await main();
