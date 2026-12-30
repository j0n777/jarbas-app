import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_VOICE_SETTINGS, type VoiceEventName, type VoiceState } from '@jarbas/protocol';
import type { Clock } from '@jarbas/voice';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeEngineSet, fakeTrainCommands } from '../../src/main/voice/fake-gate';
import { type UserWake, userWakeFile } from '../../src/main/voice/models';
import { VoiceService, type VoiceServiceOptions } from '../../src/main/voice/voice-service';
import type { MainToAudio } from '../../src/shared/audio-ipc';
import type { MainToRenderer } from '../../src/shared/ipc';

const fixtures = path.resolve(__dirname, '../fixtures/voice');
const repoRoot = path.resolve(__dirname, '../../../..');
const repoModel = path.resolve(__dirname, '../../resources/voice/jarbas.onnx');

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
const services: VoiceService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function setup(prefs: Record<string, unknown> = {}, loadModels?: VoiceServiceOptions['loadModels'], withSetup = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-setup-int-'));
  dirs.push(root);
  const dataDir = path.join(root, 'data');
  const userDataDir = path.join(root, 'desktop');
  fs.mkdirSync(path.join(dataDir, 'voice', 'run'), { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  const prefsFile = path.join(userDataDir, 'voice-settings.json');
  fs.writeFileSync(prefsFile, JSON.stringify({ enabled: true, muted: false, settings: DEFAULT_VOICE_SETTINGS, ...prefs }));
  const toAudio: MainToAudio[] = [];
  const toRenderer: MainToRenderer[] = [];
  const events: { event: VoiceEventName; detail: unknown }[] = [];
  const clock = new FakeClock();
  const logs: string[] = [];
  const load = loadModels ?? (async () => ({ msg: { type: 'models' as const, ortWasm: new Uint8Array(1), vad: new Uint8Array(1) }, wake: false }));
  const svc = new VoiceService({
    dataDir,
    userDataDir,
    bridge: {
      sayVoice: async () => null,
      listSessions: async () => [],
      brainStop: async () => {},
      answerCard: async () => null,
      voiceEvent: async (event, detail) => void events.push({ event, detail }),
      send: (m) => (toRenderer.push(m), true),
    },
    audio: { open: () => {}, close: () => {}, send: (m) => void toAudio.push(m) },
    specs: [],
    fakeEngines: fakeEngineSet(fixtures),
    loadModels: load,
    fetch: async () => new Response(null, { status: 404 }),
    focusMain: () => {},
    log: (m) => void logs.push(m),
    clock,
    ...(withSetup ? { setup: { homeDir: path.join(root, 'home'), forbidden: [repoRoot, dataDir], commands: fakeTrainCommands(fixtures, repoModel, path.join(root, 'wakeword')) } } : {}),
  });
  services.push(svc);
  const last = (): VoiceState => toRenderer.filter((m): m is Extract<MainToRenderer, { type: 'voice_state' }> => m.type === 'voice_state').at(-1)!.state;
  const lastRecord = () => toAudio.filter((m): m is Extract<MainToAudio, { type: 'record' }> => m.type === 'record').at(-1);
  return { svc, dataDir, prefsFile, toAudio, events, clock, logs, last, lastRecord };
}
type T = ReturnType<typeof setup>;
async function ready(t: T) {
  await t.svc.start();
  t.svc.onAudio({ type: 'hello' });
  t.svc.onAudio({ type: 'ready', wake: true });
  await vi.waitFor(() => expect(t.toAudio.some((m) => m.type === 'config')).toBe(true));
}
const loud = () => Int16Array.from({ length: 32_000 }, (_, i) => Math.round(8000 * Math.sin(i / 5)));
const clap = (t: T) => t.svc.onAudio({ type: 'wake', by: 'clap', peakDb: -8, outputDb: -120 });
const word = (t: T) => t.svc.onAudio({ type: 'wake', by: 'word', peakDb: -20, outputDb: -120 });

describe('VoiceService + the voice assistant (Plan 3B.1)', () => {
  it('the mic reads "recording" while a clip is captured; recorded (with its id) reaches the assistant', async () => {
    const t = setup();
    await ready(t);
    expect(t.last().setup).toMatchObject({ setupDone: false, step: 'engines', recordReady: true });
    t.svc.onRenderer({ type: 'voice_setup', action: 'open', step: 'record' });
    t.svc.onRenderer({ type: 'voice_setup', action: 'record' });
    await vi.waitFor(() => expect(t.last().setup?.phase).toBe('recording'));
    t.clock.advance(3000);
    expect(t.toAudio.at(-1)).toEqual({ type: 'record', id: 1, ms: 2000 });
    expect(t.last().mic).toBe('recording');
    // a wake during the clip opens no turn
    word(t);
    expect(t.last().phase).toBe('sleeping');
    // another id: dropped, still recording
    t.svc.onAudio({ type: 'recorded', id: 2, pcm: loud() });
    expect(t.last().mic).toBe('recording');
    t.svc.onAudio({ type: 'recorded', id: 1, pcm: loud() });
    expect(t.last().mic).toBe('watching');
    expect(t.last().setup?.pending).toBe(true);
    await vi.waitFor(() => expect(t.events.some((e) => e.event === 'setup')).toBe(true));
  });

  it('record_failed from the window fails the clip; the mic is watching again', async () => {
    const t = setup();
    await ready(t);
    t.svc.onRenderer({ type: 'voice_setup', action: 'open', step: 'record' });
    t.svc.onRenderer({ type: 'voice_setup', action: 'record' });
    await vi.waitFor(() => expect(t.last().setup?.phase).toBe('recording'));
    t.clock.advance(3000);
    t.svc.onAudio({ type: 'record_failed', id: t.lastRecord()!.id, reason: 'interrupted' });
    expect(t.last().mic).toBe('watching');
    expect(t.last().setup).toMatchObject({ phase: 'error', lastError: 'record_failed' });
  });

  it('while the assistant is open a clap or the word is its check, not a turn; closed, the clap opens a turn', async () => {
    const t = setup();
    await ready(t);
    t.svc.onRenderer({ type: 'voice_setup', action: 'open', step: 'mic' });
    clap(t);
    expect(t.last().phase).toBe('sleeping');
    expect(t.toAudio.some((m) => m.type === 'chime')).toBe(false);
    expect(t.last().setup?.checks.clap).toBe(true);
    t.svc.onRenderer({ type: 'voice_setup', action: 'open', step: 'test' });
    word(t);
    expect(t.last().phase).toBe('sleeping');
    expect(t.last().setup?.checks.word).toBe(true);
    t.svc.onRenderer({ type: 'voice_setup', action: 'close' });
    clap(t);
    expect(t.last().phase).toBe('listening');
  });

  it('the meter: level reaches the state; the voice off sends meter off before the window goes', async () => {
    const t = setup();
    await ready(t);
    t.svc.onRenderer({ type: 'voice_setup', action: 'open', step: 'mic' });
    t.svc.onRenderer({ type: 'voice_setup', action: 'meter', on: true });
    expect(t.toAudio.at(-1)).toEqual({ type: 'meter', on: true });
    t.svc.onAudio({ type: 'level', db: -30 });
    expect(t.last().setup).toMatchObject({ meterOn: true, meter: { db: -30 } });
    t.svc.onRenderer({ type: 'voice_set', enabled: false });
    await vi.waitFor(() => expect(t.last().enabled).toBe(false));
    expect(t.toAudio.filter((m) => m.type === 'meter').at(-1)).toEqual({ type: 'meter', on: false });
    expect(t.last().setup?.meterOn).toBe(false);
  });

  it('voice-settings.json cannot be written: the assistant change is undone in memory too', async () => {
    const pin = { kind: 'user', sha256: 'f'.repeat(64), trainedAt: 3, clips: 20 };
    const t = setup({ wakeModel: pin });
    await ready(t);
    expect(t.last().setup?.modelKind).toBe('user');
    fs.rmSync(t.prefsFile);
    fs.mkdirSync(t.prefsFile);
    t.svc.onRenderer({ type: 'voice_setup', action: 'use_default_model' });
    await vi.waitFor(() => expect(t.logs).toContain('voice: setup action failed'), { timeout: 4000 }); // a busy file is tried again for about 1 s
    expect(t.svc.state.setup).toMatchObject({ modelKind: 'user', savedUserModel: false });
    // positive control: writable again → the change lands
    fs.rmSync(t.prefsFile, { recursive: true });
    t.svc.onRenderer({ type: 'voice_setup', action: 'use_default_model' });
    await vi.waitFor(() => expect(fs.existsSync(t.prefsFile) && JSON.parse(fs.readFileSync(t.prefsFile, 'utf8')).savedUserModel).toEqual(pin));
    expect(t.svc.state.setup).toMatchObject({ modelKind: 'repo', savedUserModel: true });
  });

  it('rendererReset (the page going away or crashing) closes the assistant like a reload', async () => {
    const t = setup();
    await ready(t);
    t.svc.onRenderer({ type: 'voice_setup', action: 'open', step: 'test' });
    clap(t);
    expect(t.last().phase).toBe('sleeping');
    t.svc.rendererReset();
    clap(t);
    expect(t.last().phase).toBe('listening');
  });

  it('a renderer reload (did-start-loading → rendererReset) closes the assistant: meter off, and a clap opens a turn again', async () => {
    const t = setup();
    await ready(t);
    t.svc.onRenderer({ type: 'voice_setup', action: 'open', step: 'mic' });
    t.svc.onRenderer({ type: 'voice_setup', action: 'meter', on: true });
    expect(t.toAudio.at(-1)).toEqual({ type: 'meter', on: true });
    t.svc.rendererReset();
    expect(t.toAudio.filter((m) => m.type === 'meter').at(-1)).toEqual({ type: 'meter', on: false });
    expect(t.last().setup?.meterOn).toBe(false);
    clap(t);
    expect(t.last().phase).toBe('listening');
  });

  it('muted: recordReady false and the assistant cannot record', async () => {
    const t = setup({ muted: true });
    await ready(t);
    expect(t.last().setup?.recordReady).toBe(false);
    t.svc.onRenderer({ type: 'voice_setup', action: 'open', step: 'record' });
    t.svc.onRenderer({ type: 'voice_setup', action: 'record' });
    t.clock.advance(5000);
    expect(t.toAudio.some((m) => m.type === 'record')).toBe(false);
    expect(t.last().setup?.lastError).toBe('record_unavailable');
  });

  it('a voice_set keeps setupDone and the pin', async () => {
    const pin = { kind: 'user', sha256: 'd'.repeat(64), trainedAt: 3, clips: 20 };
    const t = setup({ setupDone: true, wakeModel: pin, savedUserModel: pin });
    await ready(t);
    t.svc.onRenderer({ type: 'voice_set', settings: { claps: false } });
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(t.prefsFile, 'utf8')).settings.claps).toBe(false));
    const saved = JSON.parse(fs.readFileSync(t.prefsFile, 'utf8'));
    expect(saved.setupDone).toBe(true);
    expect(saved.wakeModel).toEqual(pin);
    expect(saved.savedUserModel).toEqual(pin);
  });

  it('the user model is asked for with its stored pin; a tampered one: notice wake_user_invalid, audited, the repo model used', async () => {
    const pin = { kind: 'user', sha256: 'e'.repeat(64), trainedAt: 3, clips: 20 };
    const asked: (UserWake | undefined)[] = [];
    const t = setup({ wakeModel: pin }, async (user) => {
      asked.push(user);
      return { msg: { type: 'models', ortWasm: new Uint8Array(1), vad: new Uint8Array(1) }, wake: true, userInvalid: user !== undefined };
    });
    await ready(t);
    expect(asked[0]).toEqual({ file: userWakeFile(t.dataDir), sha256: pin.sha256 });
    await vi.waitFor(() => expect(t.last().notice).toBe('wake_user_invalid'));
    expect(t.last().engines.wake).toBe('ready');
    await vi.waitFor(() => expect(t.events).toEqual(expect.arrayContaining([{ event: 'engine', detail: { engine: 'wake', action: 'verify_failed' } }])));
    await vi.waitFor(() => expect(t.events.some((e) => e.event === 'setup' && (e.detail as { action: string }).action === 'model_invalid')).toBe(true));
    // "Voltar ao modelo padrão": the pin goes aside, the models are sent again without the user model, the notice goes
    t.svc.onRenderer({ type: 'voice_setup', action: 'use_default_model' });
    await vi.waitFor(() => expect(asked.at(-1)).toBeUndefined());
    await vi.waitFor(() => expect(t.last().notice).toBeUndefined());
    expect(JSON.parse(fs.readFileSync(t.prefsFile, 'utf8')).savedUserModel).toEqual(pin);
  });

  it('a tampered user model: modelKind repo (what is loaded) + notice; the file fixed + use_user_model → user, notice gone', async () => {
    const good = 'minha voz';
    const pin = { kind: 'user', sha256: createHash('sha256').update(good).digest('hex'), trainedAt: 3, clips: 20 };
    let dataDir = '';
    // the real check: the stored pin against the file's bytes
    const t = setup({ wakeModel: pin }, async (user) => {
      const ok = user !== undefined && fs.existsSync(user.file) && createHash('sha256').update(fs.readFileSync(user.file)).digest('hex') === user.sha256;
      return { msg: { type: 'models', ortWasm: new Uint8Array(1), vad: new Uint8Array(1) }, wake: true, userInvalid: user !== undefined && !ok };
    });
    dataDir = t.dataDir;
    fs.mkdirSync(path.dirname(userWakeFile(dataDir)), { recursive: true });
    fs.writeFileSync(userWakeFile(dataDir), 'adulterado');
    await ready(t);
    await vi.waitFor(() => expect(t.last().notice).toBe('wake_user_invalid'));
    expect(t.last().setup).toMatchObject({ modelKind: 'repo', savedUserModel: true });
    fs.writeFileSync(userWakeFile(dataDir), good);
    t.svc.onRenderer({ type: 'voice_setup', action: 'use_user_model' });
    await vi.waitFor(() => expect(t.last().setup).toMatchObject({ modelKind: 'user', savedUserModel: false }));
    expect(t.last().notice).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(t.prefsFile, 'utf8')).wakeModel).toEqual(pin);
  });

  it('without the setup option: no setup state, voice_setup ignored, wakes open turns, the old loadModels() still works', async () => {
    const t = setup({}, undefined, false);
    await ready(t);
    expect(t.last().setup).toBeUndefined();
    t.svc.onRenderer({ type: 'voice_setup', action: 'open', step: 'mic' });
    clap(t);
    expect(t.last().phase).toBe('listening');
  });
});
