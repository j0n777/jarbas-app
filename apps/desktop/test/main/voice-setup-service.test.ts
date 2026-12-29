import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VoiceEventDetail, VoiceSetupRequest } from '@jarbas/protocol';
import type { Clock } from '@jarbas/voice';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { fakeTrainCommands } from '../../src/main/voice/fake-gate';
import { userWakeFile, wakeDirOf } from '../../src/main/voice/models';
import { killAllChildren } from '../../src/main/voice/runner';
import { DEFAULT_VOICE_PREFS, type VoicePrefs, type WakeModelPin } from '../../src/main/voice/settings';
import { type PrefsPatch, RECORD_GRACE_MS, type SetupHost, VoiceSetupService } from '../../src/main/voice/setup/voice-setup-service';
import type { MainToAudio } from '../../src/shared/audio-ipc';

const fixtures = path.resolve(__dirname, '../fixtures/voice');
const repoRoot = path.resolve(__dirname, '../../../..');
const repoModel = path.resolve(__dirname, '../../resources/voice/jarbas.onnx');
const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

class FakeClock implements Clock {
  #now = 0;
  #seq = 0;
  readonly #timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.#now;
  }
  setTimeout(fn: () => void, ms: number): () => void {
    const id = ++this.#seq;
    this.#timers.set(id, { at: this.#now + ms, fn });
    return () => void this.#timers.delete(id);
  }
  advance(ms: number): void {
    const end = this.#now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.#timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.#timers.delete(next[0]);
      this.#now = next[1].at;
      next[1].fn();
    }
    this.#now = end;
  }
}

const dirs: string[] = [];
const services: VoiceSetupService[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
afterAll(() => killAllChildren());

interface MakeOptions {
  home?: 'tmp' | 'repo' | 'none';
  envReady?: boolean;
  available?: boolean;
  prefs?: Partial<VoicePrefs>;
  trainTimeoutMs?: number;
  /** The host's window: false = no window to send to. */
  window?: boolean;
  /** voice-settings.json cannot be written when the patch pins a model. */
  failPinSave?: boolean;
}
function make(o: MakeOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-setup-'));
  dirs.push(root);
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  const markers = path.join(dataDir, 'voice', 'run');
  fs.mkdirSync(markers, { recursive: true });
  const wakeword = path.join(root, 'wakeword');
  let env = o.envReady ?? true;
  const commands = { ...fakeTrainCommands(fixtures, repoModel, wakeword), envReady: () => env, available: () => o.available ?? true };
  let prefs: VoicePrefs = { ...DEFAULT_VOICE_PREFS, ...o.prefs };
  const toAudio: MainToAudio[] = [];
  const audits: VoiceEventDetail['setup'][] = [];
  const recording: boolean[] = [];
  const phases: string[] = [];
  const logs: string[] = [];
  let reloads = 0;
  let previews = 0;
  let userInvalid = false;
  let canRecord = true;
  let windowUp = o.window ?? true;
  let svc: VoiceSetupService | undefined;
  const host: SetupHost = {
    prefs: () => prefs,
    savePrefs: async (patch: PrefsPatch) => {
      if (o.failPinSave && patch.wakeModel !== undefined) throw new Error('EPERM');
      const next: Record<string, unknown> = { ...prefs };
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete next[k];
        else next[k] = v;
      }
      prefs = next as VoicePrefs;
    },
    canRecord: () => canRecord,
    toAudio: (m) => {
      if (!windowUp) return false;
      toAudio.push(m);
      return true;
    },
    setRecording: (on) => void recording.push(on),
    previewVoice: () => (previews++, true),
    reloadModels: () => void reloads++,
    userModelInvalid: () => userInvalid,
    audit: (d) => void audits.push(d),
    emit: () => {
      const p = svc?.state.phase;
      if (p && phases.at(-1) !== p) phases.push(p);
    },
    log: (m) => void logs.push(m),
  };
  const clock = new FakeClock();
  const homeDir = o.home === 'none' ? undefined : o.home === 'repo' ? repoRoot : home;
  svc = new VoiceSetupService({
    host,
    dataDir,
    homeDir,
    forbidden: [repoRoot, dataDir],
    commands,
    clock,
    countdownTickMs: 1000,
    ...(o.trainTimeoutMs !== undefined ? { trainTimeoutMs: o.trainTimeoutMs } : {}),
  });
  services.push(svc);
  return {
    svc,
    dataDir,
    home,
    markers,
    wakeword,
    toAudio,
    audits,
    recording,
    phases,
    logs,
    clock,
    recRoot: path.join(home, 'jarbas-wakeword-recordings'),
    wakeDir: wakeDirOf(dataDir),
    prefs: () => prefs,
    reloads: () => reloads,
    previews: () => previews,
    setCanRecord: (v: boolean) => void (canRecord = v),
    setUserInvalid: (v: boolean) => void (userInvalid = v),
    setWindow: (v: boolean) => void (windowUp = v),
    setEnv: (v: boolean) => void (env = v),
    mode: (m: string) => fs.writeFileSync(path.join(markers, 'fake-train.txt'), m),
  };
}
type T = ReturnType<typeof make>;
const R = (action: VoiceSetupRequest['action'], extra: Partial<VoiceSetupRequest> = {}) => ({ type: 'voice_setup', action, ...extra }) as VoiceSetupRequest;
const openStep = (t: T, step: VoiceSetupRequest['step']) => t.svc.handle(R('open', { step }));
const records = (t: T) => t.toAudio.filter((m): m is Extract<MainToAudio, { type: 'record' }> => m.type === 'record');
const meters = (t: T) => t.toAudio.filter((m) => m.type === 'meter');
const lastId = (t: T) => records(t).at(-1)!.id;
/** The window's answer to the last `record` (its id echoed). */
const answer = (t: T, pcm: Int16Array) => t.svc.onRecorded(lastId(t), pcm);
const loud = () => Int16Array.from({ length: 32_000 }, (_, i) => Math.round(8000 * Math.sin(i / 5)));
/** The trainer's --out folders (`<dataDir>/voice/wake/tmp-<rand>`) left on disk. */
const tmpOuts = (t: T) => (fs.existsSync(t.wakeDir) ? fs.readdirSync(t.wakeDir).filter((n) => n.startsWith('tmp-')) : []);
async function recordOne(t: T) {
  await t.svc.handle(R('record'));
  t.clock.advance(3000);
  answer(t, loud());
  await t.svc.handle(R('keep'));
}
async function recordClips(t: T, n: number) {
  await openStep(t, 'record');
  for (let i = 0; i < n; i++) await recordOne(t);
}
function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));
}

describe('VoiceSetupService — recording (spec 3B.1 §2 ③, §4)', () => {
  it('record is refused outside step ③ and while the assistant is closed (nothing reaches the window)', async () => {
    const t = make();
    await t.svc.handle(R('record'));
    await openStep(t, 'mic');
    await t.svc.handle(R('record'));
    await openStep(t, 'record');
    await t.svc.handle(R('close'));
    await t.svc.handle(R('record'));
    t.clock.advance(10_000);
    expect(records(t)).toHaveLength(0);
    expect(t.recording).toEqual([]);
    expect(t.svc.ignored).toBe(3);
    // positive control: open in step ③, then the 3-2-1 countdown, then one record {id, 2000}
    await openStep(t, 'record');
    await t.svc.handle(R('record'));
    expect(t.svc.state).toMatchObject({ phase: 'recording', countdown: 3 });
    t.clock.advance(1000);
    expect(t.svc.state.countdown).toBe(2);
    t.clock.advance(1000);
    expect(t.svc.state.countdown).toBe(1);
    expect(records(t)).toHaveLength(0);
    t.clock.advance(1000);
    expect(records(t)).toEqual([{ type: 'record', id: 1, ms: 2000 }]);
    expect(t.svc.state.countdown).toBeUndefined();
    expect(t.recording).toEqual([true]);
  });

  it('a kept clip is written to <home>/jarbas-wakeword-recordings/<session>/01.wav with index.json; nothing on disk before "Manter"', async () => {
    const t = make();
    await openStep(t, 'record');
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    answer(t, loud());
    expect(t.recording).toEqual([true, false]);
    expect(t.svc.state).toMatchObject({ phase: 'idle', pending: true });
    expect(fs.existsSync(t.recRoot)).toBe(false);
    await t.svc.handle(R('play'));
    expect(t.toAudio.at(-1)).toMatchObject({ type: 'play', sampleRate: 16_000 });
    await t.svc.handle(R('keep'));
    const [session] = fs.readdirSync(t.recRoot);
    const dir = path.join(t.recRoot, session!);
    expect(fs.readdirSync(dir).sort()).toEqual(['01.wav', 'index.json']);
    const wav = fs.readFileSync(path.join(dir, '01.wav'));
    expect([wav.toString('latin1', 0, 4), wav.readUInt32LE(24), wav.readUInt16LE(22), wav.readUInt16LE(34), wav.length]).toEqual(['RIFF', 16_000, 1, 16, 44 + 64_000]);
    expect(t.svc.state.clips).toEqual({ count: 1, target: 24, min: 12, items: [{ n: 1, phrase: 'Jarbas' }] });
    expect(t.audits.map((a) => a.action)).toEqual(['open', 'record', 'keep']);
    expect(t.audits.at(-1)).toEqual({ step: 'record', action: 'keep', clips: 1 });
    expect(walk(t.dataDir).filter((f) => f.endsWith('.wav'))).toEqual([]);
    // a kept clip plays back from disk
    await t.svc.handle(R('play', { clip: 1 }));
    expect(t.toAudio.at(-1)).toMatchObject({ type: 'play', sampleRate: 16_000 });
    // the next prompt alternates
    await recordOne(t);
    expect(t.svc.state.clips.items[1]).toEqual({ n: 2, phrase: 'ei Jarbas' });
  });

  it('an unsolicited recorded is dropped: nothing pending, no file', async () => {
    const t = make();
    await openStep(t, 'record');
    t.svc.onRecorded(1, loud());
    expect(t.svc.state.pending).toBe(false);
    await t.svc.handle(R('keep'));
    expect(fs.existsSync(t.recRoot)).toBe(false);
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    answer(t, loud());
    await t.svc.handle(R('discard'));
    answer(t, loud());
    expect(t.svc.state.pending).toBe(false);
    expect(fs.existsSync(t.recRoot)).toBe(false);
  });

  it('ids strictly increase; an answer with another id (stale or forged) is dropped, the clip still waits for its own', async () => {
    const t = make();
    await openStep(t, 'record');
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    const first = lastId(t);
    t.svc.onRecorded(first + 1, loud());
    t.svc.onRecordFailed(first + 1, 'busy');
    expect(t.svc.state).toMatchObject({ phase: 'recording', pending: false });
    t.svc.onRecorded(first, loud());
    expect(t.svc.state).toMatchObject({ phase: 'idle', pending: true });
    // the same id again: no longer awaited
    await t.svc.handle(R('discard'));
    t.svc.onRecorded(first, loud());
    expect(t.svc.state.pending).toBe(false);
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    const second = lastId(t);
    expect(second).toBeGreaterThan(first);
    // the late answer of the first request cannot complete the second
    t.svc.onRecorded(first, loud());
    expect(t.svc.state.phase).toBe('recording');
    t.svc.onRecordFailed(second, 'interrupted');
    expect(t.svc.state).toMatchObject({ phase: 'error', lastError: 'record_failed' });
  });

  it('a silent clip, a wrong length, a window that never answers (grace > the window deadline) or refuses, the mic unavailable (also mid-countdown)', async () => {
    const t = make();
    expect(RECORD_GRACE_MS).toBeGreaterThan(2000);
    await openStep(t, 'record');
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    answer(t, new Int16Array(32_000));
    expect(t.svc.state).toMatchObject({ phase: 'error', lastError: 'record_silent', pending: false });
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    answer(t, loud().subarray(0, 16_000));
    expect(t.svc.state.lastError).toBe('record_failed');
    await t.svc.handle(R('record'));
    t.clock.advance(3000 + 2000 + RECORD_GRACE_MS - 1);
    expect(t.svc.state.phase).toBe('recording');
    t.clock.advance(1);
    expect(t.svc.state.lastError).toBe('record_failed');
    expect(t.recording.at(-1)).toBe(false);
    // the answer after the grace is unsolicited
    answer(t, loud());
    expect(t.svc.state.pending).toBe(false);
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    t.svc.onRecordFailed(lastId(t), 'turn');
    expect(t.svc.state.lastError).toBe('record_failed');
    t.setCanRecord(false);
    const before = records(t).length;
    await t.svc.handle(R('record'));
    expect(t.svc.state).toMatchObject({ lastError: 'record_unavailable', recordReady: false });
    t.setCanRecord(true);
    await t.svc.handle(R('record'));
    t.setCanRecord(false);
    t.clock.advance(3000);
    expect(records(t).length).toBe(before);
    expect(t.svc.state.lastError).toBe('record_unavailable');
    // no window to send to at the end of the countdown
    t.setCanRecord(true);
    t.setWindow(false);
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    expect(records(t).length).toBe(before);
    expect(t.svc.state.lastError).toBe('record_unavailable');
  });

  it('cancel during the countdown and a step change during a capture stop the clip', async () => {
    const t = make();
    await openStep(t, 'record');
    await t.svc.handle(R('record'));
    t.clock.advance(1000);
    await t.svc.handle(R('cancel'));
    t.clock.advance(5000);
    expect(records(t)).toHaveLength(0);
    expect(t.svc.state.phase).toBe('idle');
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    expect(t.recording).toEqual([true]);
    await openStep(t, 'train');
    expect(t.recording).toEqual([true, false]);
    answer(t, loud());
    expect(t.svc.state.pending).toBe(false);
  });

  it('no allowed recordings folder (home inside the repository, or none): recording and retraining unavailable', async () => {
    for (const home of ['repo', 'none'] as const) {
      const t = make({ home });
      await openStep(t, 'record');
      await t.svc.handle(R('record'));
      expect(t.svc.state).toMatchObject({ lastError: 'record_unavailable', recordReady: false, retrainAvailable: false });
      expect(records(t)).toHaveLength(0);
    }
    expect(fs.existsSync(path.join(repoRoot, 'jarbas-wakeword-recordings'))).toBe(false);
  });

  it('delete one; delete all (also the training data marked as derived from the clips)', async () => {
    const t = make();
    await recordClips(t, 3);
    await t.svc.handle(R('delete', { clip: 2 }));
    expect(t.svc.state.clips.items.map((c) => c.n)).toEqual([1, 3]);
    const data = path.join(t.wakeword, 'data');
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'clips.npz'), 'x');
    fs.writeFileSync(path.join(data, '.user-derived'), 'x');
    await t.svc.handle(R('delete_all'));
    expect(t.svc.state.clips.count).toBe(0);
    expect(fs.readdirSync(t.recRoot)).toEqual([]);
    expect(fs.readdirSync(data)).toEqual([]);
    expect(t.audits.at(-1)).toEqual({ step: 'record', action: 'delete_all', clips: 0 });
  });

  it('keep, discard, play, delete and delete_all only in step ③ with the assistant open (positive control last)', async () => {
    const t = make();
    await openStep(t, 'record');
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    answer(t, loud());
    await openStep(t, 'mic');
    // the pending clip went with the step change; nothing is kept from another step
    await t.svc.handle(R('keep'));
    expect(fs.existsSync(t.recRoot)).toBe(false);
    await recordClips(t, 1);
    const plays = () => t.toAudio.filter((m) => m.type === 'play').length;
    const before = t.svc.ignored;
    for (const step of ['mic', 'train', 'test'] as const) {
      await openStep(t, step);
      await t.svc.handle(R('play', { clip: 1 }));
      await t.svc.handle(R('delete', { clip: 1 }));
      await t.svc.handle(R('delete_all'));
      await t.svc.handle(R('discard'));
    }
    await t.svc.handle(R('close'));
    await t.svc.handle(R('play', { clip: 1 }));
    await t.svc.handle(R('delete_all'));
    expect(t.svc.ignored - before).toBe(14);
    expect(plays()).toBe(0);
    expect(t.svc.state.clips.count).toBe(1);
    await openStep(t, 'record');
    await t.svc.handle(R('play', { clip: 1 }));
    expect(plays()).toBe(1);
    await t.svc.handle(R('delete_all'));
    expect(t.svc.state.clips.count).toBe(0);
  });

  it('disk actions run in click order: a delete_all clicked right after keep removes that clip too', async () => {
    const t = make();
    await openStep(t, 'record');
    await t.svc.handle(R('record'));
    t.clock.advance(3000);
    answer(t, loud());
    const keep = t.svc.handle(R('keep'));
    const all = t.svc.handle(R('delete_all'));
    await Promise.all([keep, all]);
    expect(t.svc.state.clips.count).toBe(0);
    expect(walk(t.recRoot)).toEqual([]);
  });

  it('at the 40-clip cap a record is ignored (counted)', async () => {
    const t = make();
    await recordClips(t, 40);
    const before = t.svc.ignored;
    const sent = records(t).length;
    await t.svc.handle(R('record'));
    t.clock.advance(5000);
    expect(t.svc.ignored).toBe(before + 1);
    expect(records(t).length).toBe(sent);
    expect(t.svc.state.phase).toBe('idle');
  });

  it('the clip numbers of a session run out (99): the next kept clip starts a new session', async () => {
    const t = make();
    await openStep(t, 'record');
    for (let i = 0; i < 99; i++) {
      await recordOne(t);
      await t.svc.handle(R('delete', { clip: i + 1 }));
    }
    expect(t.svc.state.clips.count).toBe(0);
    expect(fs.readdirSync(t.recRoot)).toHaveLength(1);
    t.clock.advance(5000);
    await recordOne(t);
    expect(t.svc.state).toMatchObject({ clips: { count: 1, items: [{ n: 1 }] } });
    expect(t.svc.state.lastError).toBeUndefined();
    expect(fs.readdirSync(t.recRoot)).toHaveLength(2);
  });

  it('after a restart start() lists the clips already on disk; new clips append to that session', async () => {
    const t = make();
    await recordClips(t, 3);
    await t.svc.handle(R('delete', { clip: 3 }));
    const [session] = fs.readdirSync(t.recRoot);
    t.svc.close();
    // the "restart": a new service over the same home
    const r = make();
    fs.cpSync(t.recRoot, r.recRoot, { recursive: true });
    expect(r.svc.state.clips.count).toBe(0);
    await r.svc.start();
    expect(r.svc.state.clips).toMatchObject({ count: 2, items: [{ n: 1, phrase: 'Jarbas' }, { n: 2, phrase: 'ei Jarbas' }] });
    await openStep(r, 'record');
    await recordOne(r);
    expect(r.svc.state.clips.items.map((c) => c.n)).toEqual([1, 2, 3]);
    expect(fs.readdirSync(r.recRoot)).toEqual([session]);
    expect(fs.readdirSync(path.join(r.recRoot, session!)).sort()).toEqual(['01.wav', '02.wav', '03.wav', 'index.json']);
    // "Apagar todas as gravações" still clears everything
    await r.svc.handle(R('delete_all'));
    expect(r.svc.state.clips.count).toBe(0);
    expect(fs.readdirSync(r.recRoot)).toEqual([]);
  });
});

describe('VoiceSetupService — preview_voice (the "Ouvir o Jarbas" button)', () => {
  it('speaks the fixed sentence only while open on mic or test; anywhere else it is ignored', async () => {
    const t = make();
    await t.svc.handle(R('preview_voice'));
    expect(t.previews()).toBe(0); // not open
    await openStep(t, 'engines');
    await t.svc.handle(R('preview_voice'));
    expect(t.previews()).toBe(0);
    await openStep(t, 'mic');
    await t.svc.handle(R('preview_voice'));
    expect(t.previews()).toBe(1);
    await openStep(t, 'test');
    await t.svc.handle(R('preview_voice'));
    expect(t.previews()).toBe(2);
    await t.svc.handle(R('close'));
    await t.svc.handle(R('preview_voice'));
    expect(t.previews()).toBe(2);
  });
});

describe('VoiceSetupService — steps ② and ⑤ (meter, wake checks)', () => {
  it('while open, wakes are the step checks (never a turn); closed, they are not taken', async () => {
    const t = make();
    expect(t.svc.takesWake('clap')).toBe(false);
    await openStep(t, 'mic');
    expect(t.svc.takesWake('clap')).toBe(true);
    expect(t.svc.state.checks).toEqual({ clap: true, word: false });
    await openStep(t, 'record');
    expect(t.svc.takesWake('word')).toBe(true);
    expect(t.svc.state.checks).toEqual({ clap: false, word: false });
    await openStep(t, 'test');
    t.svc.takesWake('word');
    expect(t.svc.state.checks).toEqual({ clap: false, word: true });
    await t.svc.handle(R('close'));
    expect(t.svc.takesWake('word')).toBe(false);
  });

  it('the meter: only in step ②, levels only while on, off when leaving the step', async () => {
    const t = make();
    await t.svc.handle(R('meter', { on: true }));
    await openStep(t, 'record');
    await t.svc.handle(R('meter', { on: true }));
    expect(meters(t)).toHaveLength(0);
    await openStep(t, 'mic');
    await t.svc.handle(R('meter', { on: true }));
    expect(meters(t)).toEqual([{ type: 'meter', on: true }]);
    t.svc.onLevel(-20);
    expect(t.svc.state).toMatchObject({ meterOn: true, meter: { db: -20 } });
    await openStep(t, 'record');
    expect(meters(t).at(-1)).toEqual({ type: 'meter', on: false });
    expect(t.svc.state.meterOn).toBe(false);
    t.svc.onLevel(-10);
    expect(t.svc.state.meter).toBeUndefined();
  });

  it('the meter goes off on close, on the voice off, on finish and on dispose; no window: it never turns on', async () => {
    const t = make();
    await openStep(t, 'mic');
    await t.svc.handle(R('meter', { on: true }));
    await t.svc.handle(R('close'));
    expect(meters(t).at(-1)).toEqual({ type: 'meter', on: false });
    await openStep(t, 'mic');
    await t.svc.handle(R('meter', { on: true }));
    t.svc.onVoiceOff();
    expect(meters(t).at(-1)).toEqual({ type: 'meter', on: false });
    expect(t.svc.state.meterOn).toBe(false);
    await t.svc.handle(R('meter', { on: true }));
    await t.svc.handle(R('finish'));
    expect(meters(t).at(-1)).toEqual({ type: 'meter', on: false });
    await openStep(t, 'mic');
    await t.svc.handle(R('meter', { on: true }));
    t.svc.close();
    expect(meters(t).at(-1)).toEqual({ type: 'meter', on: false });
    const w = make({ window: false });
    await openStep(w, 'mic');
    await w.svc.handle(R('meter', { on: true }));
    expect(w.svc.state.meterOn).toBe(false);
  });

  it('first run: setupDone false until finish saves it (also "Pular" without opening a step); the assistant closes', async () => {
    expect(make({ prefs: { setupDone: true } }).svc.state.setupDone).toBe(true);
    const skip = make();
    await skip.svc.handle(R('finish'));
    expect(skip.prefs().setupDone).toBe(true);
    const t = make();
    expect(t.svc.state.setupDone).toBe(false);
    await openStep(t, 'test');
    await t.svc.handle(R('finish'));
    expect(t.prefs().setupDone).toBe(true);
    expect(t.svc.state.setupDone).toBe(true);
    expect(t.svc.takesWake('clap')).toBe(false);
    expect(t.audits.at(-1)).toMatchObject({ action: 'finish' });
  });

  it('close is audited only while the assistant is open (not when closed, not after finish)', async () => {
    const stray = make();
    await stray.svc.handle(R('close'));
    expect(stray.audits).toEqual([]);
    const t = make();
    await openStep(t, 'test');
    await t.svc.handle(R('finish'));
    await t.svc.handle(R('close')); // the dialog's unmount after Concluir
    expect(t.audits.map((a) => a.action).filter((a) => a === 'close' || a === 'finish')).toEqual(['finish']);
    // positive control: an open assistant's close is audited once
    const c = make();
    await openStep(c, 'test');
    await c.svc.handle(R('close'));
    await c.svc.handle(R('close'));
    expect(c.audits.filter((a) => a.action === 'close')).toHaveLength(1);
  });
});

describe('VoiceSetupService — retraining and the model (spec 3B.1 §3, §5)', () => {
  it('retrain with the fake pipeline: training → verifying → done; the pin, the file, the reload; the --out folder gone', async () => {
    const t = make();
    // SETUP_CLIP_MIN (12) is enough
    await recordClips(t, 12);
    await openStep(t, 'train');
    await t.svc.handle(R('train'));
    expect(t.phases).toEqual(expect.arrayContaining(['training', 'verifying', 'done']));
    expect(t.svc.state).toMatchObject({ phase: 'done', modelKind: 'user', result: { verified: true, detection: 0.93, falsePerHour: 0.4, clips: 12 } });
    const file = userWakeFile(t.dataDir);
    expect(sha256(file)).toBe(sha256(repoModel));
    expect(t.prefs().wakeModel).toEqual({ kind: 'user', sha256: sha256(file), trainedAt: expect.any(Number), clips: 12 });
    expect(tmpOuts(t)).toEqual([]);
    expect(fs.readdirSync(t.wakeDir).sort()).toEqual(['jarbas-user.onnx', 'jarbas-user.results.md', 'train.log']);
    expect(fs.readFileSync(path.join(t.wakeDir, 'train.log'), 'utf8')).toContain('fake train');
    expect(t.reloads()).toBe(1);
    expect(t.audits.map((a) => a.action)).toEqual(expect.arrayContaining(['train', 'trained']));
  });

  it('verify failed: no pin, the previous model stays', async () => {
    const old: WakeModelPin = { kind: 'user', sha256: 'a'.repeat(64), trainedAt: 1, clips: 20 };
    const t = make({ prefs: { wakeModel: old } });
    await recordClips(t, 16);
    await openStep(t, 'train');
    t.mode('#fail-verify');
    await t.svc.handle(R('train'));
    expect(t.svc.state).toMatchObject({ phase: 'error', lastError: 'verify_failed', failedStep: 'verify', modelKind: 'user', result: { verified: false } });
    expect(t.prefs().wakeModel).toEqual(old);
    expect(fs.existsSync(userWakeFile(t.dataDir))).toBe(false);
    expect(tmpOuts(t)).toEqual([]);
    expect(t.reloads()).toBe(0);
  });

  it("a reported sha that is not the file's: model_invalid, no pin, the previous file untouched", async () => {
    const t = make();
    fs.mkdirSync(t.wakeDir, { recursive: true });
    fs.writeFileSync(userWakeFile(t.dataDir), 'anterior');
    await recordClips(t, 16);
    await openStep(t, 'train');
    t.mode('#bad-sha');
    await t.svc.handle(R('train'));
    expect(t.svc.state).toMatchObject({ phase: 'error', lastError: 'model_invalid', modelKind: 'repo' });
    expect(t.prefs().wakeModel).toBeUndefined();
    expect(fs.readFileSync(userWakeFile(t.dataDir), 'utf8')).toBe('anterior');
    expect(tmpOuts(t)).toEqual([]);
    expect(t.audits.map((a) => a.action)).toContain('model_invalid');
  });

  it('a retrain over an existing model: replaced, nothing set aside left behind', async () => {
    const old: WakeModelPin = { kind: 'user', sha256: 'a'.repeat(64), trainedAt: 1, clips: 20 };
    const t = make({ prefs: { wakeModel: old } });
    fs.mkdirSync(t.wakeDir, { recursive: true });
    fs.writeFileSync(userWakeFile(t.dataDir), 'anterior');
    await recordClips(t, 16);
    await openStep(t, 'train');
    await t.svc.handle(R('train'));
    expect(t.svc.state.phase).toBe('done');
    expect(sha256(userWakeFile(t.dataDir))).toBe(sha256(repoModel));
    expect(t.prefs().wakeModel?.sha256).toBe(sha256(repoModel));
    expect(fs.readdirSync(t.wakeDir).sort()).toEqual(['jarbas-user.onnx', 'jarbas-user.results.md', 'train.log']);
  });

  it('the pin cannot be saved: the previous model file and pin come back, no reload, nothing left behind', async () => {
    const old: WakeModelPin = { kind: 'user', sha256: 'a'.repeat(64), trainedAt: 1, clips: 20 };
    const t = make({ prefs: { wakeModel: old }, failPinSave: true });
    fs.mkdirSync(t.wakeDir, { recursive: true });
    fs.writeFileSync(userWakeFile(t.dataDir), 'anterior');
    await recordClips(t, 16);
    await openStep(t, 'train');
    await t.svc.handle(R('train'));
    expect(t.svc.state).toMatchObject({ phase: 'error', lastError: 'model_invalid', modelKind: 'user' });
    expect(fs.readFileSync(userWakeFile(t.dataDir), 'utf8')).toBe('anterior');
    expect(t.prefs().wakeModel).toEqual(old);
    expect(fs.readdirSync(t.wakeDir).sort()).toEqual(['jarbas-user.onnx', 'train.log']);
    expect(t.reloads()).toBe(0);
    expect(t.audits.map((a) => a.action)).toContain('model_invalid');
    // and without a previous model: the new file goes
    const fresh = make({ failPinSave: true });
    await recordClips(fresh, 16);
    await openStep(fresh, 'train');
    await fresh.svc.handle(R('train'));
    expect(fresh.svc.state.lastError).toBe('model_invalid');
    expect(fs.readdirSync(fresh.wakeDir)).toEqual(['train.log']);
  });

  it('an activation cut short: the set-aside model comes back when it is the pinned one, else it is removed', async () => {
    const t = make({ prefs: { wakeModel: { kind: 'user', sha256: createHash('sha256').update('anterior').digest('hex'), trainedAt: 1, clips: 20 } } });
    fs.mkdirSync(t.wakeDir, { recursive: true });
    fs.writeFileSync(path.join(t.wakeDir, 'jarbas-user.prev.onnx'), 'anterior');
    fs.writeFileSync(userWakeFile(t.dataDir), 'novo sem pino');
    await t.svc.start();
    expect(fs.readFileSync(userWakeFile(t.dataDir), 'utf8')).toBe('anterior');
    expect(fs.existsSync(path.join(t.wakeDir, 'jarbas-user.prev.onnx'))).toBe(false);
    const n = make({ prefs: { wakeModel: { kind: 'user', sha256: createHash('sha256').update('novo').digest('hex'), trainedAt: 2, clips: 20 } } });
    fs.mkdirSync(n.wakeDir, { recursive: true });
    fs.writeFileSync(path.join(n.wakeDir, 'jarbas-user.prev.onnx'), 'anterior');
    fs.writeFileSync(userWakeFile(n.dataDir), 'novo');
    await n.svc.start();
    expect(fs.readFileSync(userWakeFile(n.dataDir), 'utf8')).toBe('novo');
    expect(fs.existsSync(path.join(n.wakeDir, 'jarbas-user.prev.onnx'))).toBe(false);
    // the model "Voltar ao modelo padrão" put aside counts as pinned too (it can be reactivated)
    const s = make({ prefs: { savedUserModel: { kind: 'user', sha256: createHash('sha256').update('guardado').digest('hex'), trainedAt: 1, clips: 20 } } });
    fs.mkdirSync(s.wakeDir, { recursive: true });
    fs.writeFileSync(path.join(s.wakeDir, 'jarbas-user.prev.onnx'), 'guardado');
    fs.writeFileSync(userWakeFile(s.dataDir), 'novo sem pino');
    await s.svc.start();
    expect(fs.readFileSync(userWakeFile(s.dataDir), 'utf8')).toBe('guardado');
    expect(fs.existsSync(path.join(s.wakeDir, 'jarbas-user.prev.onnx'))).toBe(false);
  });

  it('cancel while the training start waits in the queue: nothing is spawned', async () => {
    const t = make();
    await recordClips(t, 16);
    await openStep(t, 'train');
    const p = t.svc.handle(R('train'));
    await t.svc.handle(R('cancel'));
    await p;
    expect(t.svc.state).toMatchObject({ phase: 'error', lastError: 'train_cancelled' });
    expect(tmpOuts(t)).toEqual([]);
    expect(fs.existsSync(path.join(t.wakeDir, 'train.log'))).toBe(false);
    // the next training is not affected by that cancel
    await t.svc.handle(R('train'));
    expect(t.svc.state.phase).toBe('done');
  });

  it('a failing step: train_failed with the step', async () => {
    const t = make();
    await recordClips(t, 16);
    await openStep(t, 'train');
    t.mode('#fail-train');
    await t.svc.handle(R('train'));
    expect(t.svc.state).toMatchObject({ phase: 'error', lastError: 'train_failed', failedStep: 'train' });
    expect(t.audits.map((a) => a.action)).toContain('train_failed');
    expect(tmpOuts(t)).toEqual([]);
  });

  it('too few clips, env missing, retraining unavailable, wrong step: nothing is spawned', async () => {
    const few = make();
    await recordClips(few, 11);
    await openStep(few, 'train');
    await few.svc.handle(R('train'));
    expect(few.svc.state.lastError).toBe('too_few_clips');
    const env = make({ envReady: false });
    await recordClips(env, 16);
    await openStep(env, 'train');
    await env.svc.handle(R('train'));
    expect(env.svc.state).toMatchObject({ lastError: 'env_missing', envReady: false });
    const un = make({ available: false });
    await recordClips(un, 16);
    await openStep(un, 'train');
    await un.svc.handle(R('train'));
    expect(un.svc.state).toMatchObject({ lastError: 'retrain_unavailable', retrainAvailable: false });
    const step = make();
    await recordClips(step, 16);
    await step.svc.handle(R('train'));
    expect(step.svc.state.phase).not.toBe('training');
    for (const t of [few, env, un, step]) {
      expect(tmpOuts(t)).toEqual([]);
      expect(fs.existsSync(path.join(t.wakeDir, 'train.log'))).toBe(false);
    }
  });

  it('cancel kills the training (busy: other actions ignored); timeout too; the previous model stays', async () => {
    const t = make();
    await recordClips(t, 16);
    await openStep(t, 'train');
    t.mode('#slow');
    const p = t.svc.handle(R('train'));
    await vi.waitFor(() => expect(tmpOuts(t)).toHaveLength(1));
    expect(t.svc.state.phase).toBe('training');
    await t.svc.handle(R('train'));
    await t.svc.handle(R('delete_all'));
    await t.svc.handle(R('use_default_model'));
    expect(t.svc.state.clips.count).toBe(16);
    await t.svc.handle(R('cancel'));
    await p;
    // (the step may still be unknown: the cancel can land before the child printed its first line)
    expect(t.svc.state).toMatchObject({ phase: 'error', lastError: 'train_cancelled', modelKind: 'repo' });
    expect(tmpOuts(t)).toEqual([]);
    const slow = make({ trainTimeoutMs: 800 });
    await recordClips(slow, 16);
    await openStep(slow, 'train');
    slow.mode('#slow');
    await slow.svc.handle(R('train'));
    expect(slow.svc.state).toMatchObject({ phase: 'error', lastError: 'train_timeout' });
    expect(tmpOuts(slow)).toEqual([]);
  });

  it('the app closed during a retrain: the step reopens as "não concluído" and the leftover --out folder goes', async () => {
    const t = make();
    const left = path.join(t.wakeDir, 'tmp-0123456789ab');
    fs.mkdirSync(left, { recursive: true });
    fs.writeFileSync(path.join(left, 'jarbas-user.onnx'), 'meio');
    await t.svc.start();
    expect(t.svc.state).toMatchObject({ phase: 'error', lastError: 'train_interrupted', modelKind: 'repo' });
    expect(tmpOuts(t)).toEqual([]);
    // nothing to clean: a clean start
    const c = make();
    await c.svc.start();
    expect(c.svc.state).toMatchObject({ phase: 'idle' });
    expect(c.svc.state.lastError).toBeUndefined();
  });

  it('prepare_env (only in step ④): ok only when the venv exists afterwards', async () => {
    const t = make({ envReady: false });
    await t.svc.handle(R('prepare_env'));
    expect(t.audits).toEqual([]);
    await openStep(t, 'train');
    expect(t.svc.state.envReady).toBe(false);
    await t.svc.handle(R('prepare_env'));
    expect(t.svc.state).toMatchObject({ phase: 'error', lastError: 'env_failed' });
    t.setEnv(true);
    await t.svc.handle(R('prepare_env'));
    expect(t.svc.state).toMatchObject({ phase: 'idle', envReady: true });
    expect(t.svc.state.lastError).toBeUndefined();
    expect(t.audits.map((a) => a.action)).toEqual(expect.arrayContaining(['prepare_env', 'env_failed', 'env_ready']));
  });

  it('use_default_model puts the pin aside; use_user_model brings it back; both reload the models', async () => {
    const pin: WakeModelPin = { kind: 'user', sha256: 'b'.repeat(64), trainedAt: 5, clips: 24 };
    const t = make({ prefs: { wakeModel: pin } });
    expect(t.svc.state).toMatchObject({ modelKind: 'user', savedUserModel: false });
    await t.svc.handle(R('use_user_model'));
    expect(t.reloads()).toBe(0);
    await t.svc.handle(R('use_default_model'));
    expect(t.prefs().wakeModel).toBeUndefined();
    expect(t.prefs().savedUserModel).toEqual(pin);
    expect(t.svc.state).toMatchObject({ modelKind: 'repo', savedUserModel: true });
    await t.svc.handle(R('use_user_model'));
    expect(t.prefs().wakeModel).toEqual(pin);
    expect(t.prefs().savedUserModel).toBeUndefined();
    expect(t.reloads()).toBe(2);
    expect(t.audits.map((a) => a.action)).toEqual(['use_default_model', 'use_user_model']);
  });

  it('modelKind is the model loaded: a pinned model failing verification reads repo (reactivable); use_user_model retries it, the pin stays', async () => {
    const pin: WakeModelPin = { kind: 'user', sha256: 'c'.repeat(64), trainedAt: 5, clips: 24 };
    const t = make({ prefs: { wakeModel: pin } });
    t.setUserInvalid(true);
    expect(t.svc.state).toMatchObject({ modelKind: 'repo', savedUserModel: true });
    await t.svc.handle(R('use_user_model'));
    expect(t.reloads()).toBe(1);
    expect(t.prefs().wakeModel).toEqual(pin);
    expect(t.prefs().savedUserModel).toBeUndefined();
    t.setUserInvalid(false);
    expect(t.svc.state).toMatchObject({ modelKind: 'user', savedUserModel: false });
    // valid: nothing to retry
    await t.svc.handle(R('use_user_model'));
    expect(t.reloads()).toBe(1);
    // no pin at all: the flag alone means nothing
    const none = make();
    none.setUserInvalid(true);
    expect(none.svc.state).toMatchObject({ modelKind: 'repo', savedUserModel: false });
  });

  it('the pinned model found invalid at load is audited (codes only)', () => {
    const t = make();
    t.svc.onUserModelInvalid();
    expect(t.audits).toEqual([{ step: 'engines', action: 'model_invalid', clips: 0 }]);
  });
});
