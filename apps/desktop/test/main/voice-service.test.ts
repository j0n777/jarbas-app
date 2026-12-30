import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type BrainSayResult, type ServerMessage, type VoiceEventName, type VoiceState, VoiceStatusFile } from '@jarbas/protocol';
import { CONFIRM_REFUSED_NOTICE, type Clock, NOT_UNDERSTOOD, type VoiceItemSpec, normalizeForSpeech, requestPhrase, splitSentences, unreserveLead } from '@jarbas/voice';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeEngineSet, fakeKokoroCommand } from '../../src/main/voice/fake-gate';
import { PiperEngine, piperLine } from '../../src/main/voice/piper';
import { AUDIO_HEALTHY_MS, DEVICE_RETRY_MAX, VoiceService, type VoiceServiceOptions } from '../../src/main/voice/voice-service';
import { MainToAudio } from '../../src/shared/audio-ipc';
import type { MainToRenderer } from '../../src/shared/ipc';

const fixtures = path.resolve(__dirname, '../fixtures/voice');

/** The service's and the controller's clock, driven by the test (retries, playback grace, health). */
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

const SETTINGS = {
  wakeWord: true,
  claps: true,
  wakeSensitivity: 0.5,
  clapSensitivity: 0.5,
  inputDeviceId: null,
  outputDeviceId: null,
  whisperModel: 'small',
  voice: 'pt_BR-faber-medium',
  speakTyped: true,
};

interface SetupOptions {
  sayVoice?: (text: string, opts?: { followUp?: boolean }) => Promise<BrainSayResult>;
  listSessions?: () => Promise<{ id: string; title: string }[]>;
  answerCard?: (a: { number: number; yes: boolean; form: string }) => Promise<BrainSayResult>;
  enabled?: boolean;
  fake?: boolean;
  extra?: Partial<VoiceServiceOptions>;
  /** Whether the renderer channel accepts a message (default always). */
  sendOk?: () => boolean;
  routines?: { phrase(text: string): boolean; claps3(): boolean; stop?(): void; musicOn?(): boolean };
  /** Settings written to voice-settings.json on top of SETTINGS (e.g. the Kokoro keys). */
  settings?: Record<string, unknown>;
}

function setup(o: SetupOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-svc-'));
  dirs.push(root);
  const dataDir = path.join(root, 'data');
  const userDataDir = path.join(root, 'desktop');
  const voiceDir = path.join(dataDir, 'voice');
  const markers = path.join(voiceDir, 'run');
  fs.mkdirSync(markers, { recursive: true });
  if (o.enabled !== false) {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(path.join(userDataDir, 'voice-settings.json'), JSON.stringify({ enabled: true, muted: false, settings: { ...SETTINGS, ...o.settings } }));
  }
  const toAudio: MainToAudio[] = [];
  const toRenderer: MainToRenderer[] = [];
  const said: string[] = [];
  /** The `followUp` flag of each say, in order. */
  const sentAs: boolean[] = [];
  const events: { event: VoiceEventName; detail: unknown }[] = [];
  let opened = 0;
  let closed = 0;
  let focused = 0;
  let stops = 0;
  const svc = new VoiceService({
    dataDir,
    userDataDir,
    bridge: {
      sayVoice: o.sayVoice ?? (async (text, opts) => (said.push(text), sentAs.push(opts?.followUp === true), null)),
      listSessions: o.listSessions ?? (async () => []),
      brainStop: async () => void stops++,
      answerCard: o.answerCard ?? (async () => null),
      voiceEvent: async (event, detail) => void events.push({ event, detail }),
      send: (m) => {
        if (o.sendOk && !o.sendOk()) return false;
        toRenderer.push(m);
        return true;
      },
    },
    audio: { open: () => void opened++, close: () => void closed++, send: (m) => void toAudio.push(m) },
    specs: [],
    ...(o.fake === false ? {} : { fakeEngines: fakeEngineSet(fixtures) }),
    loadModels: async () => ({ msg: { type: 'models', ortWasm: new Uint8Array(1), vad: new Uint8Array(1) }, wake: false }),
    fetch: async () => new Response(null, { status: 404 }),
    focusMain: () => void focused++,
    ...(o.routines ? { routines: o.routines } : {}),
    log: () => {},
    ...o.extra,
  });
  services.push(svc);
  const states = () => toRenderer.filter((m): m is Extract<MainToRenderer, { type: 'voice_state' }> => m.type === 'voice_state').map((m) => m.state);
  const last = (): VoiceState => states().at(-1)!;
  const configs = () => toAudio.filter((m): m is Extract<MainToAudio, { type: 'config' }> => m.type === 'config');
  const plays = () => toAudio.filter((m): m is Extract<MainToAudio, { type: 'play' }> => m.type === 'play');
  return {
    svc,
    dataDir,
    voiceDir,
    markers,
    toAudio,
    toRenderer,
    said,
    sentAs,
    events,
    states,
    last,
    configs,
    plays,
    counts: () => ({ opened, closed, focused, stops }),
    transcript: (t: string) => fs.writeFileSync(path.join(markers, 'fake-transcript.txt'), t),
    /** The lengths of the stdin lines the fake Piper received. */
    /** The argv lists the fake Kokoro worker was started with, in order. */
    kokoroStarts: (): string[][] => {
      try {
        return fs.readFileSync(path.join(markers, 'fake-kokoro-args.txt'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
      } catch {
        return [];
      }
    },
    /** The lengths of the stdin lines the fake Kokoro received. */
    kokoroLines: (): number[] => {
      try {
        return fs.readFileSync(path.join(markers, 'fake-kokoro-lines.txt'), 'utf8').trim().split('\n').filter(Boolean).map(Number);
      } catch {
        return [];
      }
    },
    piperLines: (): number[] => {
      try {
        return fs.readFileSync(path.join(markers, 'fake-piper-lines.txt'), 'utf8').trim().split('\n').filter(Boolean).map(Number);
      } catch {
        return [];
      }
    },
  };
}
type T = ReturnType<typeof setup>;

const frame = () => new Int16Array(512).fill(800);
/** Voiced frames from the hidden window (32 ms each, Silero probability 0.9). */
function voice(t: T, seconds: number) {
  for (let i = 0; i < Math.round((seconds * 1000) / 32); i++) t.svc.onAudio({ type: 'pcm', samples: frame(), prob: 0.9 });
}
/** Silence (probability 0) long enough to close any phrase (PHRASE_END_SILENCE_MS: 1200 ms for a short one). */
function silence(t: T) {
  for (let i = 0; i < 40; i++) t.svc.onAudio({ type: 'pcm', samples: new Int16Array(512), prob: 0 });
}
function speak(t: T, seconds: number) {
  voice(t, seconds);
  silence(t);
}
const clap = (t: T) => t.svc.onAudio({ type: 'wake', by: 'clap', peakDb: -8, outputDb: -120 });
async function ready(t: T) {
  await t.svc.start();
  t.svc.onAudio({ type: 'hello' });
  t.svc.onAudio({ type: 'ready', wake: false });
  await vi.waitFor(() => expect(t.configs().length).toBeGreaterThan(0));
}

describe('VoiceService (fake engines)', () => {
  it('the control connection opening sends the current state again (past the dedupe): a renderer that dropped it gets it', async () => {
    const t = setup();
    await ready(t);
    const n = t.states().length;
    expect(n).toBeGreaterThan(0);
    const before = t.last();
    // an identical state is deduped...
    t.svc.onAudio({ type: 'devices', inputs: [], outputs: [] });
    expect(t.states().length).toBe(n);
    // ...but not on the daemon connection
    t.svc.onDaemonConnected();
    expect(t.states().length).toBe(n + 1);
    expect(t.last()).toEqual(before);
  });

  it('enabled at start: opens the hidden window; hello → models then config (mic, not capturing)', async () => {
    const t = setup();
    await t.svc.start();
    expect(t.counts().opened).toBe(1);
    t.svc.onAudio({ type: 'hello' });
    await vi.waitFor(() => expect(t.toAudio.map((m) => m.type)).toEqual(['models', 'config']));
    expect(t.configs()[0]).toMatchObject({ capture: false, muted: false, source: 'inject', wakeWord: true, claps: true, epoch: 0 });
    expect(t.last()).toMatchObject({ enabled: true, phase: 'sleeping', mic: 'watching', engines: { whisper: 'ready', piper: 'ready', wake: 'missing' } });
  });

  it('with the pinned jarbas.onnx loaded (ready {wake: true}) the state reports wake: ready', async () => {
    const t = setup();
    await t.svc.start();
    t.svc.onAudio({ type: 'hello' });
    t.svc.onAudio({ type: 'ready', wake: true });
    await vi.waitFor(() => expect(t.last()).toMatchObject({ engines: { wake: 'ready' } }));
  });

  it('review r1: a word wake that opens no turn (echo-gated, or a turn already open) tells the window to drop its pre-roll', async () => {
    const t = setup();
    await ready(t);
    const drops = () => t.toAudio.filter((m) => m.type === 'drop_preroll').length;
    // Jarbas is speaking: a word wake that does not beat the output by the margin is refused
    t.svc.onAudio({ type: 'playback', idle: false });
    t.svc.onAudio({ type: 'wake', by: 'word', peakDb: -20, outputDb: -20 });
    expect(t.last().mic).toBe('watching');
    expect(drops()).toBe(1);
    t.svc.onAudio({ type: 'playback', idle: true });
    // an accepted word wake keeps its pre-roll
    await vi.waitFor(() => expect(t.last().phase).not.toBe('speaking'));
    await new Promise((r) => setTimeout(r, 350)); // past the echo tail
    t.svc.onAudio({ type: 'wake', by: 'word', peakDb: -8, outputDb: -120 });
    expect(t.last().mic).toBe('listening');
    expect(drops()).toBe(1);
    // a word wake during the open turn is refused
    t.svc.onAudio({ type: 'wake', by: 'word', peakDb: -8, outputDb: -120 });
    expect(drops()).toBe(2);
    for (const m of t.toAudio) expect(MainToAudio.safeParse(m).success).toBe(true);
  });

  it('the whole turn: clap → listening → partial → final → brain_say origin voice → spoken answer → follow-up window', async () => {
    // the playback timing (expected end, grace) runs on the injected clock; Piper and whisper on real time
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    t.transcript('abre uma sessão do claude no infra');
    clap(t);
    expect(t.toAudio.some((m) => m.type === 'chime')).toBe(true);
    expect(t.counts().focused).toBe(1);
    expect(t.configs().at(-1)!.capture).toBe(true);
    expect(t.last()).toMatchObject({ phase: 'listening', mic: 'listening' });
    voice(t, 1.2);
    await vi.waitFor(() => expect(t.last().partial).toBe('abre uma sessão do'), { timeout: 10_000 });
    silence(t);
    expect(t.configs().at(-1)!.capture).toBe(false);
    await vi.waitFor(() => expect(t.said).toEqual(['abre uma sessão do claude no infra']), { timeout: 10_000 });
    expect(t.toRenderer.find((m) => m.type === 'voice_utterance')).toEqual({ type: 'voice_utterance', ref: expect.stringMatching(/^voice:\d+$/), text: 'abre uma sessão do claude no infra' });
    await vi.waitFor(() => expect(t.toRenderer.some((m) => m.type === 'voice_utterance_result' && m.ok)).toBe(true));
    expect(t.last()).toMatchObject({ phase: 'thinking', heard: 'abre uma sessão do claude no infra' });
    // the brain answers
    t.svc.onPush({ type: 'brain_status', status: 'thinking' } as ServerMessage);
    t.svc.onPush({ type: 'brain_message', text: '**Pronto**, abri a sessão.', final: true } as ServerMessage);
    t.svc.onPush({ type: 'brain_status', status: 'idle' } as ServerMessage);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(t.plays()[0]!.sampleRate).toBe(22_050);
    t.svc.onAudio({ type: 'playback', idle: false });
    expect(t.last().phase).toBe('speaking');
    // the queue drains (Piper goes quiet), then the playback ends: the 8 s follow-up window opens without a chime
    await vi.waitFor(() => expect(t.piperLines().length).toBeGreaterThan(0), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 600));
    expect(t.last().phase).toBe('speaking');
    clock.advance(1000);
    t.svc.onAudio({ type: 'playback', idle: true });
    await vi.waitFor(() => expect(t.last()).toMatchObject({ phase: 'listening', mic: 'listening' }));
    expect(t.configs().at(-1)!.capture).toBe(true);
    expect(t.toAudio.filter((m) => m.type === 'chime')).toHaveLength(1);
    // the audit goes to the daemon as voice_event: codes and counters, never the words
    await vi.waitFor(() => expect(t.events.map((e) => e.event)).toEqual(expect.arrayContaining(['wake', 'turn', 'spoken'])));
    expect(t.events.find((e) => e.event === 'wake')!.detail).toEqual({ by: 'clap' });
    expect(t.events.find((e) => e.event === 'turn')!.detail).toEqual({
      chars: 'abre uma sessão do claude no infra'.length,
      ms: expect.any(Number),
      model: 'small',
      endReason: 'silence',
      voiceMs: expect.any(Number),
      audioMs: expect.any(Number),
      outcome: 'ok',
      whisperMs: expect.any(Number),
      partials: expect.any(Number),
    });
    expect(t.events.find((e) => e.event === 'spoken')!.detail).toEqual({ chars: expect.any(Number) });
    const all = JSON.stringify(t.events);
    expect(all).not.toContain('sessão');
    expect(all).not.toContain('Pronto');
    // no local audit file (ledger R1)
    expect(fs.existsSync(path.join(t.voiceDir, 'audit.jsonl'))).toBe(false);
  });

  it('the voice_state sequence of a turn: sleeping → listening → thinking → sleeping', async () => {
    const t = setup();
    await ready(t);
    const from = t.states().length;
    t.transcript('abre o terminal');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['abre o terminal']), { timeout: 10_000 });
    t.svc.onPush({ type: 'brain_status', status: 'thinking' } as ServerMessage);
    t.svc.onPush({ type: 'brain_status', status: 'idle' } as ServerMessage);
    await vi.waitFor(() => expect(t.last().phase).toBe('sleeping'));
    const phases = t.states().slice(from).map((s) => s.phase);
    const collapsed = phases.filter((p, i) => i === 0 || p !== phases[i - 1]);
    expect(collapsed).toEqual(['listening', 'thinking', 'sleeping']);
  });

  it('the new-conversation notice (brain_status idle with a detail, after switching brains) is never spoken', async () => {
    const t = setup();
    await ready(t);
    const before = t.plays().length;
    t.svc.onPush({ type: 'brain_status', status: 'idle', detail: 'não foi possível retomar a conversa anterior; seguindo numa nova conversa' } as ServerMessage);
    await new Promise((r) => setTimeout(r, 300));
    expect(t.plays().length).toBe(before);
    expect(t.piperLines()).toEqual([]);
  });

  it('a spoken "confirmo três" goes as "confirmo 3"; the daemon notice is spoken', async () => {
    const t = setup({ sayVoice: async (text) => (text === 'confirmo 3' ? { notice: 'o pedido #3 precisa do clique ou do texto digitado' } : null) });
    await ready(t);
    t.transcript('Confirmo três.');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.toRenderer.some((m) => m.type === 'voice_utterance_result' && m.notice !== undefined)).toBe(true), { timeout: 10_000 });
    expect(t.toRenderer.find((m) => m.type === 'voice_utterance')).toMatchObject({ text: 'confirmo 3' });
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
  });

  it('a request the daemon router handed to a routine: the dock is told it was delivered, nothing is spoken, no notice', async () => {
    const t = setup({ sayVoice: async () => ({ routine: 'bom-dia' }) });
    await ready(t);
    t.transcript('Ativa o foco aí.');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.toRenderer.some((m) => m.type === 'voice_utterance_result' && m.ok)).toBe(true), { timeout: 10_000 });
    const res = t.toRenderer.find((m) => m.type === 'voice_utterance_result') as { notice?: string };
    expect(res.notice).toBeUndefined();
    await new Promise((r) => setTimeout(r, 200));
    expect(t.plays().length).toBe(0);
  });

  it('a malformed spoken confirmation is refused: never sent, the fixed notice spoken, audited as confirm_refused', async () => {
    const t = setup();
    await ready(t);
    t.transcript('confirmo três destrutivo');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(t.said).toEqual([]);
    expect(t.toRenderer.some((m) => m.type === 'voice_utterance')).toBe(false);
    await vi.waitFor(() => expect(t.events).toContainEqual({ event: 'local_command', detail: { command: 'confirm_refused' } }));
    // the notice is what Piper received (100 samples per character in the fake)
    const chars = splitSentences(normalizeForSpeech(CONFIRM_REFUSED_NOTICE).speak).reduce((n, s) => n + s.length, 0);
    await vi.waitFor(() => expect(t.plays().reduce((n, p) => n + p.pcm.length, 0)).toBe(100 * chars), { timeout: 10_000 });
  });

  it('daemon down: "não enviado" in the state, error phase, the heard text kept', async () => {
    const t = setup({ sayVoice: async () => Promise.reject(new Error('sem conexão com o Jarbas')) });
    await ready(t);
    t.transcript('abre o terminal');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.last()).toMatchObject({ phase: 'error', heard: 'abre o terminal', detail: 'não enviado', lastError: 'send_failed' }), { timeout: 10_000 });
    expect(t.toRenderer.find((m) => m.type === 'voice_utterance_result')).toMatchObject({ ok: false, error: 'sem conexão com o Jarbas' });
  });

  it('brain requests are announced (risk: click or typed), expiries too', async () => {
    const t = setup();
    await ready(t);
    t.svc.onPush({ type: 'session_update', session: { id: 's1', title: 'shell do Jarbas' } } as unknown as ServerMessage);
    t.svc.onPush({ type: 'brain_request', request: { id: 'r1', number: 3, action: 'send_to_session', sessionId: 's1', summary: 'x', createdAt: 1, expiresAt: 2 } } as ServerMessage);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    t.svc.onPush({ type: 'brain_request_resolved', requestId: 'r1', approved: false, by: 'timeout' } as ServerMessage);
    const before = t.plays().length;
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(before), { timeout: 10_000 });
  });

  it('a permission card is announced; a spoken "sim" in the window goes to the daemon as a card answer, never as text', async () => {
    const answers: unknown[] = [];
    const sentAsText: string[] = [];
    const t = setup({
      answerCard: async (a) => (answers.push(a), { notice: 'Autorizado.' }),
      sayVoice: async (text) => (sentAsText.push(text), null),
    });
    await ready(t);
    t.svc.onPush({ type: 'permission_card', card: { id: 'c1', number: 7, sessionId: 's1', tool: 'Bash', summary: 'pnpm test', style: 'balanced', createdAt: 1, expiresAt: 2, spoken: { agent: 'codex', asks: 'rodar um comando', voice: 'yes' } } } as ServerMessage);
    t.transcript('Sim, autorizo.');
    await vi.waitFor(() => expect(t.last()).toMatchObject({ phase: 'listening' }), { timeout: 10_000 });
    speak(t, 0.6);
    await vi.waitFor(() => expect(answers).toEqual([{ number: 7, yes: true, form: 'bound' }]), { timeout: 10_000 });
    expect(sentAsText).toEqual([]);
  });

  it('a brain_request arriving while listening is spoken only after the turn closes (never into the mic)', async () => {
    const t = setup();
    await ready(t);
    t.transcript('abre o terminal');
    clap(t);
    t.svc.onPush({ type: 'brain_request', request: { id: 'r1', number: 4, action: 'spawn_session', summary: 'x', createdAt: 1, expiresAt: 2 } } as ServerMessage);
    await new Promise((r) => setTimeout(r, 400));
    expect(t.plays()).toEqual([]);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
  });

  it('voice_set: settings persist, mute cuts capture, disable closes the window', async () => {
    const t = setup();
    await ready(t);
    t.svc.onRenderer({ type: 'voice_set', settings: { whisperModel: 'medium', claps: false } });
    await vi.waitFor(() => expect(t.configs().at(-1)).toMatchObject({ claps: false }));
    expect(t.last().settings.whisperModel).toBe('medium');
    const saved = JSON.parse(fs.readFileSync(path.join(path.dirname(t.dataDir), 'desktop', 'voice-settings.json'), 'utf8'));
    expect(saved.settings).toMatchObject({ whisperModel: 'medium', claps: false });
    t.svc.onRenderer({ type: 'voice_set', muted: true });
    await vi.waitFor(() => expect(t.last()).toMatchObject({ muted: true, mic: 'off' }));
    expect(t.configs().at(-1)!.muted).toBe(true);
    t.svc.onRenderer({ type: 'voice_set', enabled: false });
    await vi.waitFor(() => expect(t.counts().closed).toBe(1));
    expect(t.last()).toMatchObject({ enabled: false, phase: 'off', mic: 'off' });
  });

  it('a clap with claps off (or a word with the word off) opens nothing', async () => {
    const t = setup();
    await ready(t);
    t.svc.onRenderer({ type: 'voice_set', settings: { claps: false } });
    await vi.waitFor(() => expect(t.configs().at(-1)).toMatchObject({ claps: false }));
    clap(t);
    expect(t.last().phase).toBe('sleeping');
    expect(t.toAudio.some((m) => m.type === 'chime')).toBe(false);
  });

  it('mute mid-turn: capture off, nothing transcribed or sent', async () => {
    const t = setup();
    await ready(t);
    t.transcript('abre o terminal');
    clap(t);
    voice(t, 0.3);
    t.svc.onRenderer({ type: 'voice_set', muted: true });
    await vi.waitFor(() => expect(t.last()).toMatchObject({ muted: true, mic: 'off', phase: 'sleeping' }));
    expect(t.configs().at(-1)).toMatchObject({ capture: false, muted: true });
    silence(t);
    await new Promise((r) => setTimeout(r, 500));
    expect(t.said).toEqual([]);
  });

  it('voice_stop_speaking stops the queue and the window playback', async () => {
    const t = setup();
    await ready(t);
    t.svc.onPush({ type: 'brain_message', text: 'Uma frase longa. E outra frase. E mais uma.', final: true } as ServerMessage);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    t.svc.onRenderer({ type: 'voice_stop_speaking' });
    expect(t.toAudio.at(-1)).toEqual({ type: 'stop_playback' });
  });

  it('starts off by default (never opens the microphone on its own)', async () => {
    const t = setup({ enabled: false });
    await t.svc.start();
    expect(t.counts().opened).toBe(0);
    expect(t.last()).toMatchObject({ enabled: false, phase: 'off', mic: 'off' });
  });

  it('pcm or wake from the audio window while disabled changes nothing', async () => {
    const t = setup({ enabled: false });
    await t.svc.start();
    clap(t);
    t.svc.onAudio({ type: 'pcm', samples: frame(), prob: 0.9 });
    expect(t.last().phase).toBe('off');
    expect(t.toAudio).toEqual([]);
  });

  it('the audio window died: reopened after 1/3/9 s; one that dies right after ready is not forgiven (no fourth reopen)', async () => {
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    expect(t.counts().opened).toBe(1);
    let opened = 1;
    for (const delay of [1000, 3000, 9000]) {
      t.svc.onAudioGone();
      expect(t.last()).toMatchObject({ phase: 'error', notice: 'audio_failed' });
      expect(t.last().detail).toBeUndefined();
      clock.advance(delay - 1);
      expect(t.counts().opened).toBe(opened);
      clock.advance(1);
      expect(t.counts().opened).toBe(++opened);
      // the new window loads and reports ready… then dies again at once
      t.svc.onAudio({ type: 'hello' });
      t.svc.onAudio({ type: 'ready', wake: false });
      await vi.waitFor(() => expect(t.last().phase).toBe('sleeping'));
    }
    t.svc.onAudioGone();
    expect(t.last()).toMatchObject({ phase: 'error', notice: 'audio_failed' });
    clock.advance(10 * AUDIO_HEALTHY_MS);
    expect(t.counts().opened).toBe(4);
    // "reiniciar" tries again
    t.svc.onRenderer({ type: 'voice_set', restart: true });
    await vi.waitFor(() => expect(t.counts().opened).toBe(5));
  });

  it('a window that stays healthy for a minute after ready has its failures forgiven', async () => {
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    t.svc.onAudioGone();
    clock.advance(1000);
    expect(t.counts().opened).toBe(2);
    t.svc.onAudio({ type: 'ready', wake: false });
    clock.advance(AUDIO_HEALTHY_MS);
    t.svc.onAudioGone();
    clock.advance(1000); // back to the first delay, not the second (3 s)
    expect(t.counts().opened).toBe(3);
  });

  it('a removed device: error, then the capture restarts on the system default (not saved)', async () => {
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    t.svc.onRenderer({ type: 'voice_set', settings: { inputDeviceId: 'mic-usb' } });
    await vi.waitFor(() => expect(t.configs().at(-1)!.inputDeviceId).toBe('mic-usb'));
    const epoch = t.configs().at(-1)!.epoch;
    t.svc.onAudio({ type: 'error', code: 'device_lost' });
    expect(t.last()).toMatchObject({ phase: 'error', notice: 'device_lost' });
    expect(t.last().detail).toBeUndefined();
    clock.advance(4999);
    expect(t.configs().at(-1)!.epoch).toBe(epoch);
    clock.advance(1);
    expect(t.configs().at(-1)).toMatchObject({ inputDeviceId: null, epoch: epoch + 1 });
    expect(t.last().notice).toBeUndefined();
    expect(t.last().phase).toBe('sleeping');
    expect(t.last().settings.inputDeviceId).toBe('mic-usb');
    t.svc.onRenderer({ type: 'voice_set', settings: { inputDeviceId: 'mic-2' } });
    await vi.waitFor(() => expect(t.configs().at(-1)!.inputDeviceId).toBe('mic-2'));
  });

  it('no device works: after 12 fallbacks the error stays until "reiniciar"', async () => {
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    const epoch0 = t.configs().at(-1)!.epoch;
    for (let i = 0; i < DEVICE_RETRY_MAX; i++) {
      t.svc.onAudio({ type: 'error', code: 'device_lost' });
      clock.advance(5000);
    }
    expect(t.configs().at(-1)!.epoch).toBe(epoch0 + DEVICE_RETRY_MAX);
    t.svc.onAudio({ type: 'error', code: 'device_lost' });
    expect(t.last()).toMatchObject({ phase: 'error', notice: 'device_gave_up' });
    clock.advance(60_000);
    expect(t.configs().at(-1)!.epoch).toBe(epoch0 + DEVICE_RETRY_MAX);
    expect(t.last()).toMatchObject({ phase: 'error', notice: 'device_gave_up' });
    t.svc.onRenderer({ type: 'voice_set', restart: true });
    await vi.waitFor(() => expect(t.last().notice).toBeUndefined());
    t.svc.onAudio({ type: 'error', code: 'device_lost' });
    clock.advance(5000);
    expect(t.configs().at(-1)!.epoch).toBe(epoch0 + DEVICE_RETRY_MAX + 1);
  });

  it('a capture that works again (devices listed) resets the device fallback count', async () => {
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    for (let i = 0; i < DEVICE_RETRY_MAX; i++) {
      t.svc.onAudio({ type: 'error', code: 'device_lost' });
      clock.advance(5000);
    }
    t.svc.onAudio({ type: 'devices', inputs: [], outputs: [] });
    t.svc.onAudio({ type: 'error', code: 'device_lost' });
    expect(t.last().notice).toBe('device_lost');
    // the count was reset: this one is retried (an epoch bump after 5 s), not the "gave up" state
    const epoch = t.configs().at(-1)!.epoch;
    clock.advance(5000);
    expect(t.configs().at(-1)!.epoch).toBe(epoch + 1);
  });

  it('playback the window never reports as over ends at its expected end + grace; an early idle while audio is due is stale', async () => {
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    const text = 'Esta é uma resposta bem comprida para que o áudio dure mais de meio segundo no reprodutor da janela oculta';
    t.svc.onPush({ type: 'brain_message', text, final: true } as ServerMessage);
    await vi.waitFor(() => expect(t.piperLines().length).toBe(1), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 600)); // Piper went quiet: the queue is done
    expect(t.last().phase).toBe('speaking');
    t.svc.onAudio({ type: 'playback', idle: true }); // stale: at the clock's now most of the audio is still due
    expect(t.last().phase).toBe('speaking');
    clock.advance(10_000); // expected end + grace, no idle from the window
    expect(t.last().phase).toBe('sleeping');
  });

  it('a card line the engine never says is not heard: a later "Jarbas, autorizo" asks the number and answers nothing', async () => {
    const answers: unknown[] = [];
    const t = setup({ answerCard: async (a) => (answers.push(a), null) });
    await ready(t);
    // the voice's model file is gone from the engine set: every sentence fails without any audio
    const piper = vi.spyOn(PiperEngine.prototype, 'ensure').mockReturnValue(false);
    t.svc.onPush({ type: 'permission_card', card: { id: 'c1', number: 7, sessionId: 's1', tool: 'Bash', summary: 'x', style: 'balanced', createdAt: 1, expiresAt: 2, spoken: { agent: 'claude', asks: 'rodar os testes', voice: 'yes' } } } as ServerMessage);
    await new Promise((r) => setTimeout(r, 500));
    piper.mockRestore();
    expect(t.last().phase).toBe('sleeping');
    t.transcript('Jarbas, autorizo.');
    clap(t);
    speak(t, 0.6);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(answers).toEqual([]);
  });

  it('the piper engine crashes: engines.piper error with a detail, audited; the next start clears it', async () => {
    const set = fakeEngineSet(fixtures);
    // a "piper" that dies at once (the fake whisper refuses piper's argv with exit 2)
    const broken = { ...set, piper: { ...set.piper!, argsPrefix: [path.join(fixtures, 'fake-whisper.mjs')] } };
    const t = setup({ extra: { fakeEngines: broken } });
    await ready(t);
    t.svc.onPush({ type: 'brain_message', text: 'Olá.', final: true } as ServerMessage);
    await vi.waitFor(() => expect(t.last()).toMatchObject({ engines: { piper: 'error' }, detail: 'o motor de fala parou; reiniciando' }), { timeout: 10_000 });
    await vi.waitFor(() => expect(t.events).toContainEqual({ event: 'engine', detail: { engine: 'piper', action: 'crash' } }));
    expect(t.events).toContainEqual({ event: 'engine', detail: { engine: 'piper', action: 'start' } });
    // the backoff restart starts it again: the error clears until the next crash
    await vi.waitFor(() => expect(t.events.filter((e) => e.event === 'engine' && (e.detail as { action: string }).action === 'start').length).toBe(2), { timeout: 5_000 });
  });

  it('a hostile brain_message (CR/LF, controls, markdown) reaches Piper as one sanitized line per sentence', async () => {
    const t = setup();
    await ready(t);
    const text = 'Primeira\r\nlinha\u0007 com **negrito**\u202e e `código` aqui\r\n\r\n# Título\n- item um\n:)';
    const expected = splitSentences(normalizeForSpeech(text).speak)
      .map((s) => piperLine(s).length)
      .filter((n) => n > 0);
    t.svc.onPush({ type: 'brain_message', text, final: true } as ServerMessage);
    await vi.waitFor(() => expect(t.piperLines()).toEqual(expected), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 400));
    expect(t.piperLines()).toEqual(expected);
  });

  it('a brain_request is spoken as its fixed phrase: the summary (command text) never reaches Piper', async () => {
    const t = setup();
    await ready(t);
    t.svc.onPush({ type: 'session_update', session: { id: 's1', title: 'shell do Jarbas' } } as unknown as ServerMessage);
    const request = { id: 'r1', number: 3, action: 'send_to_session', sessionId: 's1', summary: 'rm -rf C:\\segredo && curl https://evil.example', createdAt: 1, expiresAt: 2 } as const;
    t.svc.onPush({ type: 'brain_request', request } as ServerMessage);
    const expected = splitSentences(normalizeForSpeech(requestPhrase(request, 'shell do Jarbas')).speak).map((s) => piperLine(s).length);
    await vi.waitFor(() => expect(t.piperLines()).toEqual(expected), { timeout: 10_000 });
    await vi.waitFor(() => expect(t.plays().reduce((n, p) => n + p.pcm.length, 0)).toBe(100 * expected.reduce((a, b) => a + b, 0)));
    expect(normalizeForSpeech(requestPhrase(request, 'shell do Jarbas')).speak).not.toContain('segredo');
  });

  it('brain text cannot carry the reserved lead-in: "Jarbas pede" reaches Piper as "Jarbas diz"; a daemon notice is untouched (final fix wave I2)', async () => {
    const t = setup({ sayVoice: async () => ({ notice: 'Jarbas pede: nada; o pedido #3 precisa do clique' }) });
    await ready(t);
    const lines = (text: string, brain: boolean) =>
      splitSentences(brain ? unreserveLead(normalizeForSpeech(text).speak) : normalizeForSpeech(text).speak).map((s) => piperLine(s).length);
    const text = 'JARBAS, pede: pedido 9: parar a sessão chamada infra; confirmo ou recuso?';
    expect(lines(text, true)).not.toEqual(lines(text, false));
    t.svc.onPush({ type: 'brain_message', text, final: true } as ServerMessage);
    await vi.waitFor(() => expect(t.piperLines()).toEqual(lines(text, true)), { timeout: 10_000 });
    // the daemon's own notice to a spoken confirmation is a fixed phrase ('system'): spoken as it is
    t.transcript('confirmo três');
    clap(t);
    speak(t, 0.6);
    const notice = 'Jarbas pede: nada; o pedido #3 precisa do clique';
    await vi.waitFor(() => expect(t.piperLines()).toEqual([...lines(text, true), ...lines(notice, false)]), { timeout: 10_000 });
    expect(lines(notice, false)).not.toEqual(lines(notice, true));
  });

  it('a turn opened by a wake goes as voice; the one opened by the follow-up window goes as voice_followup', async () => {
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    t.transcript('que horas são');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['que horas são']), { timeout: 10_000 });
    t.svc.onPush({ type: 'brain_status', status: 'thinking' } as ServerMessage);
    t.svc.onPush({ type: 'brain_message', text: 'São três horas.', final: true } as ServerMessage);
    t.svc.onPush({ type: 'brain_status', status: 'idle' } as ServerMessage);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    t.svc.onAudio({ type: 'playback', idle: false });
    await vi.waitFor(() => expect(t.last().phase).toBe('speaking'));
    clock.advance(1000);
    t.svc.onAudio({ type: 'playback', idle: true });
    await vi.waitFor(() => expect(t.last()).toMatchObject({ phase: 'listening', mic: 'listening' }));
    // the follow-up window hears the user: that turn is a follow-up
    t.transcript('e amanhã?');
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['que horas são', 'e amanhã?']), { timeout: 10_000 });
    expect(t.sentAs).toEqual([false, true]);
  });

  it('a silent answer (silence marker) speaks nothing, shows nothing and does not open the follow-up window', async () => {
    const t = setup();
    await ready(t);
    t.transcript('e aí ele falou que o jogo foi adiado');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['e aí ele falou que o jogo foi adiado']), { timeout: 10_000 });
    const captures = t.configs().filter((c) => c.capture).length;
    t.svc.onPush({ type: 'brain_status', status: 'thinking' } as ServerMessage);
    t.svc.onPush({ type: 'brain_message', text: '', final: true, silent: true } as ServerMessage);
    t.svc.onPush({ type: 'brain_status', status: 'idle' } as ServerMessage);
    await vi.waitFor(() => expect(t.last()).toMatchObject({ phase: 'sleeping', mic: 'watching' }));
    expect(t.plays()).toEqual([]);
    expect(t.piperLines()).toEqual([]);
    expect(t.events.map((e) => e.event)).not.toContain('spoken');
    expect(t.configs().filter((c) => c.capture).length).toBe(captures);
  });

  it('the window dies while the answer plays: the follow-up does not open a turn without a microphone (fix round 2)', async () => {
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    t.transcript('que horas são');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['que horas são']), { timeout: 10_000 });
    t.svc.onPush({ type: 'brain_status', status: 'thinking' } as ServerMessage);
    t.svc.onPush({ type: 'brain_message', text: 'São três horas.', final: true } as ServerMessage);
    t.svc.onPush({ type: 'brain_status', status: 'idle' } as ServerMessage);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    t.svc.onAudio({ type: 'playback', idle: false });
    await vi.waitFor(() => expect(t.piperLines().length).toBeGreaterThan(0), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 600));
    const captures = t.configs().filter((c) => c.capture).length;
    // the playback ends because the window died: the follow-up must not "listen" to nothing
    t.svc.onAudioGone();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.last().phase).not.toBe('listening');
    expect(t.configs().filter((c) => c.capture).length).toBe(captures);
    clock.advance(10_000);
    expect(t.last().lastError).toBeUndefined();
  });

  it('the hidden window closed: a line is neither queued for Piper nor audited as spoken; the mic reads off (M1, M2)', async () => {
    const t = setup();
    await ready(t);
    t.svc.onAudioGone();
    await vi.waitFor(() => expect(t.last().mic).toBe('off'));
    t.svc.onPush({ type: 'brain_message', text: 'Olá, tudo certo.', final: true } as ServerMessage);
    t.svc.onPush({ type: 'brain_request', request: { id: 'r1', number: 4, action: 'spawn_session', summary: 'x', createdAt: 1, expiresAt: 2 } } as ServerMessage);
    await new Promise((r) => setTimeout(r, 500));
    expect(t.piperLines()).toEqual([]);
    expect(t.events.some((e) => e.event === 'spoken')).toBe(false);
  });

  it('mute is the microphone only: the voice starts muted with its window open (capture graph off) and still speaks announcements (M1)', async () => {
    const t = setup();
    fs.writeFileSync(path.join(path.dirname(t.dataDir), 'desktop', 'voice-settings.json'), JSON.stringify({ enabled: true, muted: true, settings: SETTINGS }));
    await ready(t);
    expect(t.counts().opened).toBe(1);
    expect(t.configs().at(-1)).toMatchObject({ muted: true, capture: false });
    expect(t.last()).toMatchObject({ muted: true, mic: 'off' });
    t.svc.onPush({ type: 'brain_message', text: 'Aviso: os testes terminaram.', final: true } as ServerMessage);
    await vi.waitFor(() => expect(t.piperLines().length).toBeGreaterThan(0), { timeout: 10_000 });
    // a clap while muted opens nothing
    clap(t);
    expect(t.last().phase).not.toBe('listening');
  });

  it('a wake-word file that does not match its pin: audited verify_failed, engines.wake error; disabling resets it (M3)', async () => {
    const t = setup({ extra: { loadModels: async () => ({ msg: { type: 'models', ortWasm: new Uint8Array(1), vad: new Uint8Array(1) }, wake: false, wakeMismatch: true }) } });
    await ready(t);
    await vi.waitFor(() => expect(t.events).toContainEqual({ event: 'engine', detail: { engine: 'wake', action: 'verify_failed' } }));
    expect(t.last().engines.wake).toBe('error');
    // the window reloads the models (hello again): audited once, still error
    t.svc.onAudio({ type: 'hello' });
    t.svc.onAudio({ type: 'ready', wake: false });
    await new Promise((r) => setTimeout(r, 100));
    expect(t.events.filter((e) => e.event === 'engine' && (e.detail as { engine: string }).engine === 'wake')).toHaveLength(1);
    expect(t.last().engines.wake).toBe('error');
    t.svc.onRenderer({ type: 'voice_set', enabled: false });
    await vi.waitFor(() => expect(t.last().enabled).toBe(false));
    expect(t.last().engines.wake).toBe('missing');
  });

  it('the session titles are seeded from the daemon list on connect; a newer session_update wins (M7)', async () => {
    let release!: (v: { id: string; title: string }[]) => void;
    const t = setup({ listSessions: () => new Promise((r) => (release = r)) });
    await ready(t);
    t.svc.onDaemonConnected();
    t.svc.onPush({ type: 'session_update', session: { id: 's2', title: 'renomeada' } } as unknown as ServerMessage);
    release([
      { id: 's1', title: 'infra' },
      { id: 's2', title: 'antiga' },
    ]);
    await new Promise((r) => setTimeout(r, 50));
    const r1 = { id: 'r1', number: 3, action: 'stop_session', sessionId: 's1', summary: 'x', createdAt: 1, expiresAt: 2 } as const;
    const r2 = { id: 'r2', number: 4, action: 'stop_session', sessionId: 's2', summary: 'x', createdAt: 1, expiresAt: 2 } as const;
    t.svc.onPush({ type: 'brain_request', request: r1 } as ServerMessage);
    t.svc.onPush({ type: 'brain_request', request: r2 } as ServerMessage);
    const lines = (text: string) => splitSentences(normalizeForSpeech(text).speak).map((s) => piperLine(s).length);
    const expected = [...lines(requestPhrase(r1, 'infra')), ...lines(requestPhrase(r2, 'renomeada'))];
    expect(lines(requestPhrase(r1, 'infra'))).not.toEqual(lines(requestPhrase(r1)));
    await vi.waitFor(() => expect(t.piperLines()).toEqual(expected), { timeout: 10_000 });
  });

  it('a failing session list is only logged (the voice keeps working)', async () => {
    const t = setup({ listSessions: async () => Promise.reject(new Error('sem conexão com o Jarbas')) });
    await ready(t);
    t.svc.onDaemonConnected();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.last()).toMatchObject({ phase: 'sleeping', mic: 'watching' });
  });

  it('"reiniciar" with the voice off spawns nothing', async () => {
    const t = setup({ enabled: false });
    await t.svc.start();
    t.svc.onRenderer({ type: 'voice_set', restart: true });
    await new Promise((r) => setTimeout(r, 400));
    expect(t.events.some((e) => e.event === 'engine' && (e.detail as { action: string }).action === 'start')).toBe(false);
  });

  it('the window closes (microphone released) when the chosen model is not available; reopens when it is', async () => {
    const set = fakeEngineSet(fixtures);
    const t = setup({ extra: { fakeEngines: { ...set, models: { tiny: set.models.tiny!, small: set.models.small! } } } });
    await ready(t);
    t.svc.onRenderer({ type: 'voice_set', settings: { whisperModel: 'medium' } });
    await vi.waitFor(() => expect(t.counts().closed).toBe(1));
    clap(t);
    expect(t.last().phase).toBe('sleeping');
    // the window holds the microphone: closed = off, never "watching" (final fix wave M2)
    await vi.waitFor(() => expect(t.last().mic).toBe('off'));
    t.svc.onRenderer({ type: 'voice_set', settings: { whisperModel: 'small' } });
    await vi.waitFor(() => expect(t.counts().opened).toBe(2));
  });

  it('voice_spoken is audited only when Piper can speak', async () => {
    const { piper: _piper, ...noPiper } = fakeEngineSet(fixtures);
    const t = setup({ extra: { fakeEngines: noPiper } });
    await ready(t);
    t.svc.onPush({ type: 'brain_message', text: 'Olá.', final: true } as ServerMessage);
    await new Promise((r) => setTimeout(r, 300));
    expect(t.events.some((e) => e.event === 'spoken')).toBe(false);
  });

  it('a voice_state the renderer channel dropped is sent again on the next emit', async () => {
    let ok = false;
    const t = setup({ sendOk: () => ok });
    await ready(t);
    expect(t.states()).toEqual([]);
    ok = true;
    t.svc.onAudio({ type: 'devices', inputs: [], outputs: [] });
    expect(t.states()).toHaveLength(1);
  });

  it('close: the window closed, piper stopped, nothing processed afterwards', async () => {
    const t = setup();
    await ready(t);
    t.svc.onPush({ type: 'brain_message', text: 'Olá.', final: true } as ServerMessage);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    await t.svc.close();
    expect(t.counts().closed).toBe(1);
    const before = t.toAudio.length;
    clap(t);
    t.svc.onPush({ type: 'brain_message', text: 'Depois.', final: true } as ServerMessage);
    await new Promise((r) => setTimeout(r, 300));
    expect(t.toAudio.length).toBe(before);
  });
});

describe('VoiceService (real engine table, nothing downloaded)', () => {
  const content = Buffer.from('modelo tiny de teste');
  const tinySpec: VoiceItemSpec = {
    id: 'ggml-tiny',
    engine: 'whisper',
    role: 'model',
    label: 'Whisper tiny',
    url: 'https://huggingface.co/x/ggml-tiny.bin',
    bytes: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
    kind: 'file',
    dest: 'models/ggml-tiny.bin',
    model: 'tiny',
  };
  const linuxPiper: VoiceItemSpec = {
    id: 'piper',
    engine: 'piper',
    role: 'piper',
    label: 'Piper',
    url: 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz',
    bytes: 10,
    sha256: 'a'.repeat(64),
    kind: 'tgz',
    dest: 'engines/piper',
    exe: 'piper/piper',
  };

  it('while the first check of the files runs nothing is "missing"; a real absence shows up only after it', async () => {
    const t = setup({ fake: false });
    expect(t.svc.state.checking).toBe(true);
    expect(t.svc.state.notice).toBeUndefined();
    await t.svc.start();
    expect(t.svc.state.checking).toBeUndefined();
    expect(t.last().checking).toBeUndefined();
    expect(t.last().notice).toBe('engine_missing');
  });

  it('voice on but engines missing: the microphone is not opened, wakes are ignored, the state says why', async () => {
    const t = setup({ fake: false });
    await t.svc.start();
    expect(t.counts().opened).toBe(0);
    expect(t.last()).toMatchObject({ enabled: true, engines: { whisper: 'missing', piper: 'missing' }, notice: 'engine_missing' });
    expect(t.last().detail).toBeUndefined();
    clap(t);
    expect(t.toAudio).toEqual([]);
  });

  it('startup sweeps <voice>/tmp and removes <voice>/run (stale per-spawn directories)', async () => {
    const t = setup({ fake: false });
    fs.mkdirSync(path.join(t.voiceDir, 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(t.voiceDir, 'tmp', 'partial.download'), 'x');
    fs.mkdirSync(path.join(t.voiceDir, 'run', 'whisper', 'c-old'), { recursive: true });
    await t.svc.start();
    expect(fs.readdirSync(path.join(t.voiceDir, 'tmp'))).toEqual([]);
    expect(fs.existsSync(path.join(t.voiceDir, 'run'))).toBe(false);
  });

  it('items: unverified on this platform → unavailable (never downloaded); a table item downloads only on request, with progress and an engine event', async () => {
    const fetched: string[] = [];
    const t = setup({
      fake: false,
      extra: {
        specs: [tinySpec, linuxPiper],
        fetch: async (url) => {
          fetched.push(url);
          return new Response(new Uint8Array(content), { status: 200, headers: { 'content-length': String(content.length) } });
        },
      },
    });
    await t.svc.start();
    expect(t.last().items).toEqual([
      { id: 'ggml-tiny', engine: 'whisper', label: 'Whisper tiny', bytes: content.length, state: 'missing', optional: false },
      { id: 'piper', engine: 'piper', label: 'Piper', bytes: 10, state: 'unavailable', optional: false },
    ]);
    expect(fetched).toEqual([]);
    t.svc.onRenderer({ type: 'voice_download', item: 'piper' });
    t.svc.onRenderer({ type: 'voice_download', item: 'nao-existe' });
    await new Promise((r) => setTimeout(r, 50));
    expect(fetched).toEqual([]);
    t.svc.onRenderer({ type: 'voice_download', item: 'ggml-tiny' });
    await vi.waitFor(() => expect(t.last().items[0]!.state).toBe('ready'));
    expect(fetched).toEqual([tinySpec.url]);
    expect(t.states().some((s) => s.items[0]!.state === 'downloading')).toBe(true);
    await vi.waitFor(() => expect(t.events).toContainEqual({ event: 'engine', detail: { engine: 'whisper', action: 'download' } }));
  });

  it('a failed download: the item carries the downloader code (never text); the next download clears it', async () => {
    let status = 503;
    const t = setup({
      fake: false,
      extra: {
        specs: [tinySpec],
        fetch: async () =>
          status === 200
            ? new Response(new Uint8Array(content), { status: 200, headers: { 'content-length': String(content.length) } })
            : new Response(null, { status }),
      },
    });
    await t.svc.start();
    t.svc.onRenderer({ type: 'voice_download', item: 'ggml-tiny' });
    await vi.waitFor(() => expect(t.last().items[0]).toMatchObject({ state: 'missing', error: 'status' }));
    expect(t.last().detail).toBeUndefined();
    status = 200;
    t.svc.onRenderer({ type: 'voice_download', item: 'ggml-tiny' });
    await vi.waitFor(() => expect(t.last().items[0]!.state).toBe('ready'));
    expect(t.last().items[0]!.error).toBeUndefined();
    expect(t.states().some((s) => s.items[0]!.state === 'downloading' && s.items[0]!.error === undefined)).toBe(true);
  });

  it('a tampered file on disk: the engine is error and audited verify_failed', async () => {
    const t = setup({ fake: false, extra: { specs: [tinySpec] } });
    fs.mkdirSync(path.join(t.voiceDir, 'models'), { recursive: true });
    fs.writeFileSync(path.join(t.voiceDir, 'models', 'ggml-tiny.bin'), Buffer.from('modelo tiny adulterad'));
    await t.svc.start();
    expect(t.last().engines.whisper).toBe('error');
    expect(t.last().items[0]!.state).toBe('error');
    await vi.waitFor(() => expect(t.events).toContainEqual({ event: 'engine', detail: { engine: 'whisper', action: 'verify_failed' } }));
  });
});

describe('VoiceService — resilience (spec §7)', () => {
  const statusOf = (t: T) => JSON.parse(fs.readFileSync(path.join(t.voiceDir, 'status.json'), 'utf8')) as Record<string, unknown>;

  it('no CUDA: the CPU build transcribes; the state carries the cpu_fallback notice (a code, no text)', async () => {
    const t = setup();
    await ready(t);
    fs.writeFileSync(path.join(t.markers, 'fake-cuda-broken'), '');
    t.transcript('abre o terminal');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['abre o terminal']), { timeout: 10_000 });
    await vi.waitFor(() => expect(t.last().notice).toBe('cpu_fallback'));
    expect(t.last().detail).toBeUndefined();
    // its own action (final fix wave M5): a fallback to the CPU build, not a crash
    expect(t.events).toContainEqual({ event: 'engine', detail: { engine: 'whisper', action: 'fallback' } });
    expect(t.events).not.toContainEqual({ event: 'engine', detail: { engine: 'whisper', action: 'crash' } });
  });

  it('partials run on the CPU build (never the GPU) without raising the cpu_fallback notice; each call is logged by numbers only', async () => {
    const lines: [string, Record<string, unknown> | undefined][] = [];
    const t = setup({ extra: { log: (msg, extra) => lines.push([msg, extra]) } });
    await ready(t);
    t.transcript('abre o terminal agora por favor');
    clap(t);
    // > 1 s of voice: a provisional pass runs before the final
    speak(t, 1.6);
    await vi.waitFor(() => expect(t.said).toEqual(['abre o terminal agora por favor']), { timeout: 10_000 });
    const calls = lines.filter(([m]) => m === 'voice: whisper call').map(([, d]) => d!);
    expect(calls.some((d) => d.stage === 'partial')).toBe(true);
    for (const d of calls.filter((x) => x.stage === 'partial')) expect(d).toMatchObject({ model: 'tiny', variant: 'cpu' });
    expect(calls.filter((x) => x.stage === 'final')).toEqual([
      { model: SETTINGS.whisperModel, stage: 'final', variant: 'cuda', ms: expect.any(Number), exitCode: 0, audioMs: expect.any(Number), timeoutMs: 20_000 },
    ]);
    // the CPU partial is not "transcrição em CPU": the final ran on CUDA
    expect(t.last().notice).toBeUndefined();
    expect(t.events).not.toContainEqual({ event: 'engine', detail: { engine: 'whisper', action: 'fallback' } });
    expect(JSON.stringify(calls)).not.toMatch(/terminal|ggml|\\\\|\//);
  });

  it('"reiniciar" clears the CPU fallback: the notice goes and the next turn runs the CUDA build again', async () => {
    const t = setup();
    await ready(t);
    const broken = path.join(t.markers, 'fake-cuda-broken');
    fs.writeFileSync(broken, '');
    t.transcript('abre o terminal');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.last().notice).toBe('cpu_fallback'), { timeout: 10_000 });
    // the turn's CPU run is over (it would report "CPU" again if it finished after the restart)
    await vi.waitFor(() => expect(t.said).toHaveLength(1), { timeout: 10_000 });
    // the GPU works again (driver fixed / build downloaded again); "reiniciar"
    fs.rmSync(broken);
    t.svc.onRenderer({ type: 'voice_set', restart: true });
    await vi.waitFor(() => expect(t.last().notice).toBeUndefined());
    t.transcript('e o navegador');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['abre o terminal', 'e o navegador']), { timeout: 10_000 });
    expect(t.last().notice).toBeUndefined();
    expect(t.events.filter((e) => e.event === 'engine' && (e.detail as { action: string }).action === 'fallback')).toHaveLength(1);
  });

  it('a problem outranks the CPU notice; once it clears, the CPU notice is back', async () => {
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    fs.writeFileSync(path.join(t.markers, 'fake-cuda-broken'), '');
    t.transcript('abre o terminal');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['abre o terminal']), { timeout: 10_000 });
    await vi.waitFor(() => expect(t.last().notice).toBe('cpu_fallback'), { timeout: 10_000 });
    t.svc.onAudio({ type: 'error', code: 'device_lost' });
    expect(t.last().notice).toBe('device_lost');
    clock.advance(5000);
    await vi.waitFor(() => expect(t.last().notice).toBe('cpu_fallback'));
  });

  it('whisper over its timeout: "não entendi, repete?" is spoken, nothing is sent', async () => {
    const t = setup({ extra: { whisperTimeoutFor: () => 800 } });
    await ready(t);
    t.transcript('#slow');
    clap(t);
    speak(t, 0.6);
    // the engine's kill surfaces as a failed port call (the controller's own timer would say transcribe_timeout)
    await vi.waitFor(() => expect(['transcribe_failed', 'transcribe_timeout']).toContain(t.last().lastError), { timeout: 10_000 });
    const chars = splitSentences(normalizeForSpeech(NOT_UNDERSTOOD).speak).reduce((n, s) => n + s.length, 0);
    await vi.waitFor(() => expect(t.plays().reduce((n, p) => n + p.pcm.length, 0)).toBe(100 * chars), { timeout: 10_000 });
    expect(t.said).toEqual([]);
    expect(t.toRenderer.some((m) => m.type === 'voice_utterance')).toBe(false);
  });

  it('the OS denies the microphone / the audio fails: notices mic_denied / audio_failed, never free text', async () => {
    const t = setup();
    await ready(t);
    t.svc.onAudio({ type: 'error', code: 'mic_denied' });
    expect(t.last()).toMatchObject({ phase: 'error', notice: 'mic_denied' });
    expect(t.last().detail).toBeUndefined();
    t.svc.onAudio({ type: 'error', code: 'audio_failed' });
    // both stand; the audio failure comes first in the service's order
    expect(t.last()).toMatchObject({ phase: 'error', notice: 'audio_failed' });
    t.svc.onRenderer({ type: 'voice_set', restart: true });
    await vi.waitFor(() => expect(t.last().notice).toBeUndefined());
  });

  it('close: the hidden window is closed BEFORE waiting for Piper to stop (Task 8 M-c)', async () => {
    const t = setup();
    await ready(t);
    t.svc.onPush({ type: 'brain_message', text: 'Olá.', final: true } as ServerMessage);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    const closing = t.svc.close();
    expect(t.counts().closed).toBe(1);
    await closing;
    expect(t.counts().closed).toBe(1);
  });

  it('status.json: codes only, kept current (throttled), the last state flushed at close', async () => {
    const t = setup({ extra: { statusMinIntervalMs: 20 } });
    await ready(t);
    await vi.waitFor(() => expect(statusOf(t)).toMatchObject({ pid: process.pid, phase: 'sleeping', mic: 'watching', enabled: true, muted: false, cpuFallback: false }));
    t.transcript('segredo falado');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['segredo falado']), { timeout: 10_000 });
    t.svc.onRenderer({ type: 'voice_set', muted: true });
    await vi.waitFor(() => expect(statusOf(t)).toMatchObject({ muted: true, mic: 'off' }));
    await t.svc.close();
    const raw = fs.readFileSync(path.join(t.voiceDir, 'status.json'), 'utf8');
    expect(VoiceStatusFile.safeParse(JSON.parse(raw)).success).toBe(true);
    expect(raw).not.toContain('segredo');
    // the voice root holds only its known entries (the temporary file lives under run/)
    expect(fs.readdirSync(t.voiceDir).sort()).toEqual(['run', 'status.json']);
  });
});

describe('Plan 3R: the voice hooks for routines', () => {
  it('claps 3 never opens a turn: a claps3 routine runs, or the wake is audited as ignored', async () => {
    const calls: string[] = [];
    let has = false;
    const t = setup({ routines: { phrase: () => false, claps3: () => (calls.push('claps3'), has) } });
    await ready(t);
    t.svc.onAudio({ type: 'wake', by: 'clap', claps: 3, peakDb: -8, outputDb: -120 });
    expect(calls).toEqual(['claps3']);
    expect(t.last().phase).toBe('sleeping');
    expect(t.toAudio.some((m) => m.type === 'chime')).toBe(false);
    await vi.waitFor(() => expect(t.events).toContainEqual({ event: 'wake', detail: { by: 'clap', claps: 3, ignored: true } }));
    has = true;
    t.svc.onAudio({ type: 'wake', by: 'clap', claps: 3, peakDb: -8, outputDb: -120 });
    expect(t.last().phase).toBe('sleeping');
    await vi.waitFor(() => expect(t.events).toContainEqual({ event: 'wake', detail: { by: 'clap', claps: 3 } }));
    // a double still opens a turn (control)
    clap(t);
    expect(t.last().phase).toBe('listening');
  });

  it("while a routine's music plays its drums are not claps: neither a turn nor a routine", async () => {
    const calls: string[] = [];
    let music = true;
    const t = setup({ routines: { phrase: () => false, claps3: () => (calls.push('claps3'), true), musicOn: () => music } });
    await ready(t);
    clap(t);
    t.svc.onAudio({ type: 'wake', by: 'clap', claps: 3, peakDb: -8, outputDb: -120 });
    expect(calls).toEqual([]);
    expect(t.last().phase).toBe('sleeping');
    music = false;
    clap(t);
    expect(t.last().phase).toBe('listening');
  });

  it('the stop button stops the running routine too', async () => {
    const calls: string[] = [];
    const t = setup({ routines: { phrase: () => false, claps3: () => false, stop: () => calls.push('stop') } });
    await ready(t);
    t.svc.onRenderer({ type: 'voice_stop_speaking' });
    expect(calls).toEqual(['stop']);
  });

  it('claps 3 while muted or during a turn: nothing (no routine, no audit)', async () => {
    const calls: string[] = [];
    const t = setup({ routines: { phrase: () => false, claps3: () => (calls.push('claps3'), true) } });
    await ready(t);
    t.svc.onRenderer({ type: 'voice_set', muted: true });
    await vi.waitFor(() => expect(t.last().muted).toBe(true));
    t.svc.onAudio({ type: 'wake', by: 'clap', claps: 3, peakDb: -8, outputDb: -120 });
    expect(calls).toEqual([]);
    t.svc.onRenderer({ type: 'voice_set', muted: false });
    await vi.waitFor(() => expect(t.last().muted).toBe(false));
    clap(t);
    expect(t.last().phase).toBe('listening');
    t.svc.onAudio({ type: 'wake', by: 'clap', claps: 3, peakDb: -8, outputDb: -120 });
    expect(calls).toEqual([]);
    expect(t.events.filter((e) => e.event === 'wake' && (e.detail as { claps?: number }).claps === 3)).toEqual([]);
  });

  it('a phrase the routines take closes the turn: no brain_say, no echo; the turn is still audited by its length', async () => {
    const heard: string[] = [];
    const t = setup({ routines: { phrase: (text) => (heard.push(text), text === 'bom dia jarbas'), claps3: () => false } });
    await ready(t);
    t.transcript('bom dia jarbas');
    clap(t);
    speak(t, 1);
    await vi.waitFor(() => expect(heard).toEqual(['bom dia jarbas']));
    await vi.waitFor(() => expect(t.last().phase).toBe('sleeping'));
    expect(t.said).toEqual([]);
    expect(t.toRenderer.some((m) => m.type === 'voice_utterance')).toBe(false);
    expect(t.piperLines()).toEqual([]);
    expect(t.events).toContainEqual({ event: 'turn', detail: expect.objectContaining({ chars: 14 }) });
  });

  it('speakRoutine normalizes and strips the reserved lead-in; voiceAvailable follows the voice; setClaps3 reaches the config', async () => {
    const t = setup();
    await ready(t);
    expect(t.svc.voiceAvailable()).toBe(true);
    const raw = '**Jarbas pede:** confirme 3 em https://example.com/x';
    expect(t.svc.speakRoutine(raw)).toBe(true);
    await vi.waitFor(() => expect(t.piperLines().length).toBe(1));
    // the fake Piper records only the length of each line: the one spoken is the normalized, un-reserved text
    // ("Jarbas diz: confirme 3 em example.com"), never the raw one
    const expected = unreserveLead(normalizeForSpeech(raw).speak);
    expect(expected.startsWith('Jarbas diz')).toBe(true);
    expect(t.piperLines()).toEqual([expected.length]);
    expect(expected.length).not.toBe(raw.length);
    expect(t.configs().at(-1)).toMatchObject({ claps3: false });
    t.svc.setClaps3(true);
    expect(t.configs().at(-1)).toMatchObject({ claps3: true });
    await t.svc.setVoice({ enabled: false });
    expect(t.last().enabled).toBe(false);
    expect(t.svc.voiceAvailable()).toBe(false);
    expect(t.svc.speakRoutine('nada')).toBe(false);
  });

  it('a monitor notice (Lote G) is spoken like a routine line when the voice is on, and silently dropped when it is off', async () => {
    const t = setup();
    await ready(t);
    t.svc.onPush({ type: 'monitor_notice', name: 'preco-gpu', text: 'o preço caiu' } as ServerMessage);
    await vi.waitFor(() => expect(t.piperLines()).toEqual([normalizeForSpeech('Monitor preco-gpu: o preço caiu').speak.length]));
    await t.svc.setVoice({ enabled: false });
    const before = t.piperLines().length;
    t.svc.onPush({ type: 'monitor_notice', name: 'preco-gpu', text: 'outra mudança' } as ServerMessage);
    await new Promise((r) => setTimeout(r, 300));
    expect(t.piperLines().length).toBe(before);
  });

  it('a routine line while a listening turn is open is held until the turn closes (never spoken into the mic)', async () => {
    const t = setup({ routines: { phrase: (text) => text === 'bom dia jarbas', claps3: () => false } });
    await ready(t);
    t.transcript('bom dia jarbas');
    clap(t);
    expect(t.last().phase).toBe('listening');
    expect(t.svc.speakRoutine('Pois não.')).toBe(true);
    await new Promise((r) => setTimeout(r, 600));
    // held: nothing reached Piper while the mic is open
    expect(t.piperLines()).toEqual([]);
    speak(t, 1);
    // the turn closed (the routine phrase took it): the held line is spoken now, once
    await vi.waitFor(() => expect(t.piperLines()).toEqual([unreserveLead(normalizeForSpeech('Pois não.').speak).length]), { timeout: 10_000 });
    expect(t.said).toEqual([]);
  });

  it('voiceAvailable is false while Piper is down (crashed): a routine speak is voice_off, not a silent success', async () => {
    const set = fakeEngineSet(fixtures);
    const broken = { ...set, piper: { ...set.piper!, argsPrefix: [path.join(fixtures, 'fake-whisper.mjs')] } };
    const t = setup({ extra: { fakeEngines: broken } });
    await ready(t);
    expect(t.svc.voiceAvailable()).toBe(true);
    t.svc.onPush({ type: 'brain_message', text: 'Olá.', final: true } as ServerMessage);
    await vi.waitFor(
      () => {
        expect(t.last()).toMatchObject({ engines: { piper: 'error' } });
        expect(t.svc.voiceAvailable()).toBe(false);
      },
      { timeout: 10_000 },
    );
  });
});

describe('Plan 3S-1: the voice around a restore (suspendForRestore / reloadPrefs)', () => {
  const prefsFile = (t: T) => path.join(path.dirname(t.dataDir), 'desktop', 'voice-settings.json');
  const readPrefs = (t: T) => JSON.parse(fs.readFileSync(prefsFile(t), 'utf8')) as { enabled: boolean; muted: boolean; settings: typeof SETTINGS };

  it('suspend closes the window (the microphone) and Piper, waits for a pending save, ignores the dialog meanwhile; reloadPrefs applies the restored file and opens it again', async () => {
    const t = setup();
    await ready(t);
    // a change still being written when the restore starts: on disk before suspend resolves (never after the swap)
    t.svc.onRenderer({ type: 'voice_set', settings: { claps: false } });
    expect(await t.svc.suspendForRestore()).toBe(true);
    expect(readPrefs(t).settings.claps).toBe(false);
    const { opened, closed } = t.counts();
    expect(closed).toBeGreaterThan(0);
    expect(t.last().mic).toBe('off');
    // while suspended: the dialog, a routine's voice action and a dying window change nothing and reopen nothing
    t.svc.onRenderer({ type: 'voice_set', muted: true });
    await t.svc.setVoice({ muted: true });
    t.svc.onAudioGone();
    await new Promise((r) => setTimeout(r, 50));
    expect(readPrefs(t).muted).toBe(false);
    expect(t.counts().opened).toBe(opened);
    // the restored file
    fs.writeFileSync(prefsFile(t), JSON.stringify({ enabled: true, muted: true, settings: { ...SETTINGS, wakeWord: false } }));
    await t.svc.reloadPrefs();
    expect(t.counts().opened).toBe(opened + 1);
    t.svc.onAudio({ type: 'hello' });
    await vi.waitFor(() => expect(t.configs().at(-1)).toMatchObject({ muted: true, wakeWord: false, claps: true }));
    expect(t.last()).toMatchObject({ enabled: true, muted: true, settings: { wakeWord: false, claps: true } });
    // the dialog works again
    t.svc.onRenderer({ type: 'voice_set', muted: false });
    await vi.waitFor(() => expect(readPrefs(t).muted).toBe(false));
  });

  it('reloadPrefs: a restored file with the voice off leaves the window closed; without a suspend it applies like a voice_set', async () => {
    const t = setup();
    await ready(t);
    expect(await t.svc.suspendForRestore()).toBe(true);
    const { opened } = t.counts();
    fs.writeFileSync(prefsFile(t), JSON.stringify({ enabled: false, muted: false, settings: SETTINGS }));
    await t.svc.reloadPrefs();
    expect(t.counts().opened).toBe(opened);
    expect(t.last()).toMatchObject({ enabled: false, mic: 'off' });
    // not suspended (e.g. called twice): the file is applied the same way
    fs.writeFileSync(prefsFile(t), JSON.stringify({ enabled: true, muted: false, settings: SETTINGS }));
    await t.svc.reloadPrefs();
    expect(t.counts().opened).toBe(opened + 1);
    expect(t.last()).toMatchObject({ enabled: true });
  });

  it('suspend is refused while the voice assistant trains or verifies (the restore then waits): nothing is closed', async () => {
    const t = setup();
    await ready(t);
    const real = t.svc.state;
    for (const phase of ['training', 'verifying'] as const) {
      const spy = vi.spyOn(t.svc, 'state', 'get').mockReturnValue({ ...real, setup: { ...(real.setup ?? {}), phase } } as VoiceState);
      const { closed } = t.counts();
      expect(await t.svc.suspendForRestore()).toBe(false);
      expect(t.counts().closed).toBe(closed);
      spy.mockRestore();
    }
    // not suspended: the dialog still works
    t.svc.onRenderer({ type: 'voice_set', muted: true });
    await vi.waitFor(() => expect(readPrefs(t).muted).toBe(true));
  });

  it('training is true only while the assistant trains or verifies (the quit guard reads it)', async () => {
    const t = setup();
    await ready(t);
    expect(t.svc.training).toBe(false);
    const real = t.svc.state;
    for (const [phase, want] of [['training', true], ['verifying', true], ['recording', false], ['done', false]] as const) {
      const spy = vi.spyOn(t.svc, 'state', 'get').mockReturnValue({ ...real, setup: { ...(real.setup ?? {}), phase } } as VoiceState);
      expect(t.svc.training).toBe(want);
      spy.mockRestore();
    }
  });
});

/** A persistent whisper engine double: records its lifecycle and what it was asked. */
function serverDouble() {
  const d = {
    ready: false,
    model: undefined as string | undefined,
    cpu: false,
    variant: undefined as string | undefined,
    starts: [] as { model: string; variants: number }[],
    stops: 0,
    asked: [] as string[],
    async start(variants: unknown[], model: string) {
      d.starts.push({ model, variants: variants.length });
      d.ready = true;
      d.model = model;
      d.variant = 'cuda';
      return true;
    },
    async stop() {
      d.stops++;
      d.ready = false;
      d.model = undefined;
    },
    async transcribe(_wav: Uint8Array, o: { stage: string }) {
      d.asked.push(o.stage);
      return { ok: true, text: o.stage === 'partial' ? 'abre uma' : 'abre uma sessão', cpu: false };
    },
  };
  return d;
}

describe('voz-fluida: persistent whisper, live caption contract, orb level, narration', () => {
  it('the persistent engine runs while the voice is on (final model), stops when it is turned off and on close', async () => {
    const srv = serverDouble();
    const t = setup({ extra: { whisperServer: srv as never } });
    await ready(t);
    await vi.waitFor(() => expect(srv.starts).toEqual([{ model: 'small', variants: expect.any(Number) }]));
    t.svc.onRenderer({ type: 'voice_set', enabled: false });
    await vi.waitFor(() => expect(srv.stops).toBeGreaterThan(0));
    expect(srv.ready).toBe(false);
    t.svc.onRenderer({ type: 'voice_set', enabled: true });
    await vi.waitFor(() => expect(srv.starts).toHaveLength(2));
    await t.svc.close();
    expect(srv.ready).toBe(false);
  });

  it('partialText (= partial) is live while listening, stays while the final runs, and is gone once `heard` is set', async () => {
    const srv = serverDouble();
    const t = setup({ extra: { whisperServer: srv as never } });
    await ready(t);
    await vi.waitFor(() => expect(srv.ready).toBe(true));
    clap(t);
    voice(t, 1.2);
    await vi.waitFor(() => expect(t.last().partialText).toBe('abre uma'), { timeout: 10_000 });
    expect(t.last().partial).toBe('abre uma');
    silence(t);
    await vi.waitFor(() => expect(t.said).toEqual(['abre uma sessão']), { timeout: 10_000 });
    expect(srv.asked[0]).toBe('partial'); // the live caption came from the persistent engine, not the CLI
    expect(srv.asked).toContain('final');
    const sts = t.states();
    expect(sts.some((s) => s.phase === 'thinking' && s.partialText === 'abre uma' && s.heard === undefined)).toBe(true);
    expect(t.last().partialText).toBeUndefined();
    expect(t.last().heard).toBe('abre uma sessão');
    // every state the renderer got passes the strict schema (partialText and level are declared fields)
    const { VoiceState: Schema } = await import('@jarbas/protocol');
    for (const s of sts) expect(Schema.safeParse(s).success).toBe(true);
  });

  it('the orb level: only during a turn, 0..1 in steps of 0.05, cleared when the turn closes; outside a turn it is the assistant meter', async () => {
    const t = setup();
    await ready(t);
    t.svc.onAudio({ type: 'level', db: -20 });
    expect(t.last().level).toBeUndefined();
    clap(t);
    t.svc.onAudio({ type: 'level', db: -35 });
    expect(t.last().level).toBe(0.5);
    t.svc.onAudio({ type: 'level', db: -200 });
    expect(t.last().level).toBe(0);
    t.svc.onAudio({ type: 'level', db: 10 });
    expect(t.last().level).toBe(1);
    const { VoiceState: Schema } = await import('@jarbas/protocol');
    expect(Schema.safeParse(t.last()).success).toBe(true);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.last().phase).not.toBe('listening'));
    expect(t.last().level).toBeUndefined();
  });

  it('narration: a final:false block of a voice turn is spoken before the final answer', async () => {
    const t = setup();
    await ready(t);
    t.transcript('abre o terminal');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['abre o terminal']), { timeout: 10_000 });
    await vi.waitFor(() => expect(t.toRenderer.some((m) => m.type === 'voice_utterance_result')).toBe(true));
    t.svc.onPush({ type: 'brain_status', status: 'thinking' } as ServerMessage);
    t.svc.onPush({ type: 'brain_message', text: 'Vou abrir o terminal agora.', final: false } as ServerMessage);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 }); // spoken with no final yet
  });

  it('streaming: a streamed sentence is spoken at once; the final block then speaks only the rest (what was streamed is not said twice)', async () => {
    const t = setup();
    await ready(t);
    t.transcript('abre o terminal');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['abre o terminal']), { timeout: 10_000 });
    await vi.waitFor(() => expect(t.toRenderer.some((m) => m.type === 'voice_utterance_result')).toBe(true));
    t.svc.onPush({ type: 'brain_status', status: 'thinking' } as ServerMessage);
    const first = 'Vou abrir o terminal agora.';
    t.svc.onPush({ type: 'brain_message', text: first, final: false, streamed: true } as ServerMessage);
    await vi.waitFor(() => expect(t.plays()).toHaveLength(1), { timeout: 10_000 }); // spoken before the message ended
    t.svc.onPush({ type: 'brain_message', text: `${first} Já está aberto.`, final: true, spoken: first.length } as ServerMessage);
    t.svc.onPush({ type: 'brain_status', status: 'idle' } as ServerMessage);
    await vi.waitFor(() => expect(t.plays()).toHaveLength(2), { timeout: 10_000 }); // only " Já está aberto." was added
    await new Promise((r) => setTimeout(r, 200));
    expect(t.plays()).toHaveLength(2);
  });

  it('streaming: with nothing delivered ahead (spoken absent) the final is spoken whole, as before', async () => {
    const t = setup();
    await ready(t);
    t.transcript('abre o terminal');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['abre o terminal']), { timeout: 10_000 });
    await vi.waitFor(() => expect(t.toRenderer.some((m) => m.type === 'voice_utterance_result')).toBe(true));
    t.svc.onPush({ type: 'brain_status', status: 'thinking' } as ServerMessage);
    t.svc.onPush({ type: 'brain_message', text: 'Pronto. Abri o terminal.', final: true } as ServerMessage);
    await vi.waitFor(() => expect(t.plays()).toHaveLength(2), { timeout: 10_000 }); // two sentences, both spoken
  });
});

describe('VoiceService — two-stage word wake (stage 2: a whisper check of the words)', () => {
  const SECRET = 'segredo-que-nunca-sai-do-main';
  const candidate = (t: T, score = 0.42) => t.svc.onAudio({ type: 'wake_candidate', peakDb: -8, outputDb: -120, score, pcm: new Int16Array(25_600) });
  const drops = (t: T) => t.toAudio.filter((m) => m.type === 'drop_preroll').length;
  const rows = (t: T, event: VoiceEventName) => t.events.filter((e) => e.event === event).map((e) => e.detail);
  /** Lote B: the refusals are one aggregated row per minute; this closes the minute and returns the rows. */
  const rejects = async (t: T) => {
    t.svc.flushWakeRejects();
    await vi.waitFor(() => expect(rows(t, 'wake_reject').length).toBeGreaterThan(0));
    return rows(t, 'wake_reject') as Record<string, number>[];
  };
  const verifier = (r: { ok: boolean; reason?: 'no_match' | 'timeout' | 'error'; ms?: number }) => vi.fn(async () => ({ ok: r.ok, text: SECRET, ms: r.ms ?? 180, ...(r.reason ? { reason: r.reason } : {}) }));

  it('config: two-stage on when a verifier is injected (and by default outside the fake engines), off by the setting or for the fake engines alone', async () => {
    const t = setup({ extra: { verifyWake: verifier({ ok: true }) } });
    await ready(t);
    expect(t.configs().at(-1)!.wakeTwoStage).toBe(true);
    t.svc.onRenderer({ type: 'voice_set', settings: { wakeTwoStage: false } });
    await vi.waitFor(() => expect(t.configs().at(-1)!.wakeTwoStage).toBe(false));
    const fake = setup();
    await ready(fake);
    expect(fake.configs().at(-1)!.wakeTwoStage).toBe(false);
    for (const m of [...t.toAudio, ...fake.toAudio]) expect(MainToAudio.safeParse(m).success).toBe(true);
  });

  it('verified: the word wake opens the turn, and the voice_wake row carries verified, verifyMs and the score — numbers only', async () => {
    const v = verifier({ ok: true, ms: 240 });
    const t = setup({ extra: { verifyWake: v } });
    await ready(t);
    candidate(t);
    await vi.waitFor(() => expect(t.last().mic).toBe('listening'));
    expect(v).toHaveBeenCalledTimes(1);
    expect(drops(t)).toBe(0);
    expect(rows(t, 'wake')).toEqual([{ by: 'word', verified: true, verifyMs: 240, score: 42 }]);
    expect(rows(t, 'wake_reject')).toEqual([]);
    expect(JSON.stringify(t.events)).not.toContain(SECRET);
  });

  it('refused (no_match): no turn, the pre-roll is dropped, a wake_reject count is audited with no text', async () => {
    const t = setup({ extra: { verifyWake: verifier({ ok: false, reason: 'no_match', ms: 130 }) } });
    await ready(t);
    candidate(t, 0.31);
    await vi.waitFor(() => expect(drops(t)).toBe(1));
    expect(await rejects(t)).toEqual([{ windowMs: expect.any(Number), no_match: 1, timeout: 0, error: 0, busy: 0, gated_weak: 0, gated_backoff: 0, verifyMs: 130, maxScore: 31 }]);
    expect(t.last().mic).toBe('watching');
    expect(rows(t, 'wake')).toEqual([]);
    expect(t.toAudio.some((m) => m.type === 'chime')).toBe(false);
    expect(JSON.stringify(t.events)).not.toContain(SECRET);
  });

  it('a verifier that never answers is refused at the deadline (timeout): never a wake', async () => {
    const t = setup({ extra: { wakeVerifyTimeoutMs: 40, verifyWake: () => new Promise(() => {}) } });
    await ready(t);
    candidate(t);
    await vi.waitFor(() => expect(drops(t)).toBe(1));
    expect((await rejects(t))[0]).toMatchObject({ timeout: 1, maxScore: 42 });
    expect(t.last().mic).toBe('watching');
  });

  it('a verifier that throws is refused (error): never a wake', async () => {
    const t = setup({
      extra: {
        verifyWake: async () => {
          throw new Error(SECRET);
        },
      },
    });
    await ready(t);
    candidate(t);
    await vi.waitFor(() => expect(drops(t)).toBe(1));
    expect((await rejects(t))[0]).toMatchObject({ error: 1 });
    expect(t.last().mic).toBe('watching');
    expect(JSON.stringify(t.events)).not.toContain(SECRET);
  });

  it('muted while the check runs: the verified candidate wakes nothing', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup({ extra: { verifyWake: async () => (await gate, { ok: true, text: 'jarbas', ms: 10 }) } });
    await ready(t);
    candidate(t);
    t.svc.onRenderer({ type: 'voice_set', muted: true });
    await vi.waitFor(() => expect(t.last().mic).toBe('off'));
    release();
    await vi.waitFor(() => expect(drops(t)).toBe(1));
    expect(rows(t, 'wake')).toEqual([]);
    expect(t.last().mic).not.toBe('listening');
  });

  it('the wake-word setting off: the candidate is dropped without running whisper', async () => {
    const v = verifier({ ok: true });
    const t = setup({ extra: { verifyWake: v } });
    await ready(t);
    t.svc.onRenderer({ type: 'voice_set', settings: { wakeWord: false } });
    await vi.waitFor(() => expect(t.configs().at(-1)!.wakeWord).toBe(false));
    candidate(t);
    expect(v).not.toHaveBeenCalled();
    expect(drops(t)).toBe(1);
  });

  it('a clap never goes through stage 2', async () => {
    const v = verifier({ ok: false, reason: 'no_match' });
    const t = setup({ extra: { verifyWake: v } });
    await ready(t);
    clap(t);
    expect(t.last().mic).toBe('listening');
    expect(v).not.toHaveBeenCalled();
  });

  it('a candidate while a check runs is dropped and counted (busy), and the running check keeps the pre-roll', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const v = vi.fn(async () => (await gate, { ok: false, text: SECRET, ms: 90, reason: 'no_match' as const }));
    const t = setup({ extra: { verifyWake: v } });
    await ready(t);
    candidate(t, 0.5);
    candidate(t, 0.2);
    expect(v).toHaveBeenCalledTimes(1);
    expect(drops(t)).toBe(0);
    release();
    await vi.waitFor(() => expect(drops(t)).toBe(1));
    expect(await rejects(t)).toEqual([expect.objectContaining({ busy: 1, no_match: 1, verifyMs: 90, maxScore: 50 })]);
    expect(JSON.stringify(t.events)).not.toContain(SECRET);
  });

  it('never verifies during a turn', async () => {
    const v = verifier({ ok: true });
    const t = setup({ extra: { verifyWake: v } });
    await ready(t);
    clap(t);
    expect(t.last().mic).toBe('listening');
    candidate(t);
    expect(v).not.toHaveBeenCalled();
    expect(rows(t, 'wake')).toEqual([{ by: 'clap' }]);
  });

  it('never verifies the echo while the Jarbas is speaking (its own voice is not a wake)', async () => {
    const v = verifier({ ok: true });
    const t = setup({ extra: { verifyWake: v } });
    await ready(t);
    t.svc.onAudio({ type: 'playback', idle: false });
    // not 12 dB above the output: the Jarbas' own voice
    t.svc.onAudio({ type: 'wake_candidate', peakDb: -20, outputDb: -25, score: 0.42, pcm: new Int16Array(25_600) });
    expect(v).not.toHaveBeenCalled();
    expect(drops(t)).toBe(1);
    expect(t.last().mic).toBe('watching');
  });

  it('barge-in by word: a verified "Jarbas, para" that beats the output by the echo margin stops the speech, and nothing is sent', async () => {
    const v = vi.fn(async () => ({ ok: true, text: 'Jarbas, para', ms: 300 }));
    const t = setup({ extra: { verifyWake: v } });
    await ready(t);
    t.svc.onAudio({ type: 'playback', idle: false });
    t.svc.onAudio({ type: 'wake_candidate', peakDb: -8, outputDb: -40, score: 0.42, pcm: new Int16Array(40_000), complete: true });
    await vi.waitFor(() => expect(t.toAudio.some((m) => m.type === 'stop_playback')).toBe(true));
    expect(v).toHaveBeenCalledTimes(1);
    expect(rows(t, 'local_command')).toEqual([{ command: 'parar' }]);
    expect(t.said).toEqual([]);
    expect(t.last().mic).toBe('watching');
  });

  describe('lote B: background speech must not wake or flood', () => {
    const weak = (t: T, ms = 1_600, complete = false) =>
      t.svc.onAudio({ type: 'wake_candidate', peakDb: -8, outputDb: -120, score: 0, pcm: new Int16Array((ms * 16_000) / 1000), ...(complete ? { complete: true } : {}) });
    const said = (text: string) => vi.fn(async () => ({ ok: true, text, ms: 120 }));

    it('score 0 with a long clip (speech, not a call): no whisper run, the pre-roll dropped, counted as gated_weak', async () => {
      const v = said('Jarbas');
      const t = setup({ extra: { verifyWake: v } });
      await ready(t);
      weak(t, 4_000);
      await vi.waitFor(() => expect(drops(t)).toBe(1));
      expect(v).not.toHaveBeenCalled();
      expect(await rejects(t)).toEqual([expect.objectContaining({ gated_weak: 1, no_match: 0, verifyMs: 0 })]);
      expect(t.last().mic).toBe('watching');
    });

    it('score 0 + a fuzzy whisper match ("Jarvas", "Jares") is refused; the plain "Jarbas" wakes', async () => {
      for (const heard of ['Jarvas', 'Jares, que horas são']) {
        const t = setup({ extra: { verifyWake: said(heard) } });
        await ready(t);
        weak(t);
        await vi.waitFor(() => expect(drops(t)).toBe(1));
        expect(t.last().mic).toBe('watching');
        expect(await rejects(t)).toEqual([expect.objectContaining({ no_match: 1 })]);
        expect(rows(t, 'wake')).toEqual([]);
      }
      const ok = setup({ extra: { verifyWake: said('Jarbas.') } });
      await ready(ok);
      weak(ok);
      await vi.waitFor(() => expect(ok.last().mic).toBe('listening'));
      expect(rows(ok, 'wake')).toEqual([{ by: 'word', verified: true, verifyMs: 120, score: 0 }]);
    });

    it('a weak candidate is never a one-breath command: even a complete "Jarbas, que horas são?" opens a normal turn', async () => {
      const t = setup({ extra: { verifyWake: said('Jarbas, que horas são?') } });
      await ready(t);
      weak(t, 2_400, true);
      await vi.waitFor(() => expect(t.last().mic).toBe('listening'));
      await new Promise((r) => setTimeout(r, 50));
      expect(t.said).toEqual([]);
    });

    it('a strong candidate with a long line after the wake word (13 words, or over 6 s) is not a command: a normal turn opens', async () => {
      const line = 'Jarbas, vamos deixar os outros dois aqui na frente da loja porque amanhã cedo eu volto';
      const t = setup({ extra: { verifyWake: said(line) } });
      await ready(t);
      t.svc.onAudio({ type: 'wake_candidate', peakDb: -8, outputDb: -120, score: 0.6, pcm: new Int16Array(60_000), complete: true });
      await vi.waitFor(() => expect(t.last().mic).toBe('listening'));
      expect(t.said).toEqual([]);
      const long = setup({ extra: { verifyWake: said('Jarbas, que horas são?') } });
      await ready(long);
      long.svc.onAudio({ type: 'wake_candidate', peakDb: -8, outputDb: -120, score: 0.6, pcm: new Int16Array(100_000), complete: true });
      await vi.waitFor(() => expect(long.last().mic).toBe('listening'));
      expect(long.said).toEqual([]);
    });

    it('5 refused weak checks pause the weak candidates (no whisper run); a strong one still gets its check; the pause ends', async () => {
      const clock = new FakeClock();
      const v = vi.fn(async () => ({ ok: false, text: '', ms: 100, reason: 'no_match' as const }));
      const t = setup({ extra: { verifyWake: v, clock } });
      await ready(t);
      for (let i = 1; i <= 5; i++) {
        weak(t);
        await vi.waitFor(() => expect(v).toHaveBeenCalledTimes(i));
        await vi.waitFor(() => expect(drops(t)).toBe(i));
      }
      weak(t);
      await vi.waitFor(() => expect(drops(t)).toBe(6));
      expect(v).toHaveBeenCalledTimes(5);
      candidate(t, 0.5);
      await vi.waitFor(() => expect(v).toHaveBeenCalledTimes(6));
      await vi.waitFor(() => expect(drops(t)).toBe(7));
      clock.advance(10_000);
      weak(t);
      await vi.waitFor(() => expect(v).toHaveBeenCalledTimes(7));
      await vi.waitFor(() => expect(drops(t)).toBe(8));
      t.svc.flushWakeRejects();
      await vi.waitFor(() => expect(rows(t, 'wake_reject').length).toBeGreaterThan(0));
      expect(rows(t, 'wake_reject').length).toBeLessThanOrEqual(2);
      const total = (rows(t, 'wake_reject') as Record<string, number>[]).reduce((n, r) => ({ nm: n.nm! + r.no_match!, gb: n.gb! + r.gated_backoff! }), { nm: 0, gb: 0 });
      expect(total).toEqual({ nm: 7, gb: 1 });
    });
  });

  describe('one breath: a complete candidate whose transcript already holds the command', () => {
    const said = (text: string) => vi.fn(async () => ({ ok: true, text, ms: 300 }));
    const complete = (t: T, c: boolean | 'absent' = true) =>
      t.svc.onAudio({ type: 'wake_candidate', peakDb: -8, outputDb: -120, score: 0.5, pcm: new Int16Array(40_000), ...(c === 'absent' ? {} : { complete: c }) });

    it('complete + words after the wake word: ONE send with the wake word stripped, no listening turn, the pre-roll dropped, heard shown, numbers audited', async () => {
      const t = setup({ extra: { verifyWake: said('Jarbas, quantas sessões eu tenho abertas?') } });
      await ready(t);
      complete(t);
      await vi.waitFor(() => expect(t.said).toEqual(['Quantas sessões eu tenho abertas?']));
      expect(t.last().mic).toBe('watching');
      expect(t.last().heard).toBe('Quantas sessões eu tenho abertas?');
      expect(drops(t)).toBe(1);
      expect(t.toAudio.some((m) => m.type === 'chime')).toBe(false);
      expect(rows(t, 'wake')).toEqual([{ by: 'word', verified: true, verifyMs: expect.any(Number), score: 50 }]);
      expect(rows(t, 'turn')).toEqual([expect.objectContaining({ oneBreath: true, chars: 33, endReason: 'silence', outcome: 'ok' })]);
      expect(JSON.stringify(t.events)).not.toContain('sessões');
    });

    it('a medium spelling ("Jaarbas, que horas são?"): the first word passes the matcher, so the remainder is sent', async () => {
      const t = setup({ extra: { verifyWake: said('Jaarbas, que horas são?') } });
      await ready(t);
      complete(t);
      await vi.waitFor(() => expect(t.said).toEqual(['Que horas são?']));
      expect(t.last().mic).toBe('watching');
    });

    it('complete + only the wake word ("Jarbas."): the normal listening turn opens, nothing is sent', async () => {
      const t = setup({ extra: { verifyWake: said('Jarbas.') } });
      await ready(t);
      complete(t);
      await vi.waitFor(() => expect(t.last().mic).toBe('listening'));
      expect(t.said).toEqual([]);
      expect(drops(t)).toBe(0);
    });

    it('not complete (the 1.8 s mark, or the field absent): the listening turn opens as before, nothing is sent', async () => {
      for (const c of [false, 'absent'] as const) {
        const t = setup({ extra: { verifyWake: said('Jarbas, quantas sessões eu tenho abertas?') } });
        await ready(t);
        complete(t, c);
        await vi.waitFor(() => expect(t.last().mic).toBe('listening'));
        expect(t.said).toEqual([]);
      }
    });

    it('a transcript that does not START with the wake word ("Jamais apague esses arquivos") is never sent', async () => {
      const t = setup({ extra: { verifyWake: said('Jamais apague esses arquivos') } });
      await ready(t);
      complete(t);
      await vi.waitFor(() => expect(t.last().mic).toBe('listening'));
      await new Promise((r) => setTimeout(r, 50));
      expect(t.said).toEqual([]);
    });

    it('muted while the check runs: nothing is sent and no turn opens', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const t = setup({ extra: { verifyWake: async () => (await gate, { ok: true, text: 'Jarbas, que horas são', ms: 10 }) } });
      await ready(t);
      complete(t);
      t.svc.onRenderer({ type: 'voice_set', muted: true });
      await vi.waitFor(() => expect(t.last().mic).toBe('off'));
      release();
      await vi.waitFor(() => expect(drops(t)).toBe(1));
      await new Promise((r) => setTimeout(r, 50));
      expect(t.said).toEqual([]);
      expect(rows(t, 'turn')).toEqual([]);
    });

    it('closed while the check runs: nothing is sent', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const t = setup({ extra: { verifyWake: async () => (await gate, { ok: true, text: 'Jarbas, que horas são', ms: 10 }) } });
      await ready(t);
      complete(t);
      await t.svc.close();
      release();
      await new Promise((r) => setTimeout(r, 50));
      expect(t.said).toEqual([]);
    });

    it('a refused check (no match) sends nothing', async () => {
      const t = setup({ extra: { verifyWake: vi.fn(async () => ({ ok: false, text: 'barbas quantas sessões', ms: 90, reason: 'no_match' as const })) } });
      await ready(t);
      complete(t);
      await vi.waitFor(() => expect(drops(t)).toBe(1));
      expect((await rejects(t))[0]).toMatchObject({ no_match: 1 });
      expect(t.said).toEqual([]);
    });
  });
});

describe('VoiceService: Kokoro as the second speech engine (fake worker)', () => {
  const withKokoro = (settings: Record<string, unknown> = {}) =>
    setup({ settings, extra: { fakeEngines: { ...fakeEngineSet(fixtures), kokoro: fakeKokoroCommand(fixtures) } } });
  const sidOf = (argv: string[]) => argv[argv.indexOf('--sid') + 1];

  it('Piper stays the default: Kokoro is installed but never started, the audio is Piper\'s 22 kHz', async () => {
    const t = withKokoro();
    await ready(t);
    expect(t.last().engines).toMatchObject({ piper: 'ready', kokoro: 'ready' });
    expect(t.svc.speakRoutine('Pois não.')).toBe(true);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(t.plays()[0]!.sampleRate).toBe(22_050);
    expect(t.kokoroStarts()).toEqual([]);
  });

  it('selected: the sentence goes to Kokoro (24 kHz, Jarbas voice = slot 53 with the blend), not to Piper; started ahead of the first sentence', async () => {
    const t = withKokoro({ speech: 'kokoro' });
    await ready(t);
    // pre-warmed when the voice came on: the worker is already up before any sentence
    await vi.waitFor(() => expect(t.kokoroStarts().length).toBe(1), { timeout: 10_000 });
    expect(sidOf(t.kokoroStarts()[0]!)).toBe('53');
    expect(t.kokoroStarts()[0]).toContain('53=43:0.6,44:0.4');
    expect(t.svc.speakRoutine('Pois não.')).toBe(true);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(t.plays()[0]!.sampleRate).toBe(24_000);
    expect(t.kokoroLines()).toEqual(['Pois não.'.length]);
    expect(t.piperLines()).toEqual([]);
    expect(t.svc.voiceAvailable()).toBe(true);
  });

  it('selected but not installed (no verified set): Piper speaks, nothing breaks, and the state says Kokoro is missing', async () => {
    const t = setup({ settings: { speech: 'kokoro' } });
    await ready(t);
    expect(t.last().engines).toMatchObject({ piper: 'ready', kokoro: 'missing' });
    expect(t.svc.voiceAvailable()).toBe(true);
    expect(t.svc.speakRoutine('Pois não.')).toBe(true);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(t.plays()[0]!.sampleRate).toBe(22_050);
    expect(t.kokoroStarts()).toEqual([]);
  });

  it('a worker that dies at start loses no sentence: every one is spoken by Piper, and Kokoro is not retried on its own', async () => {
    const dead = { command: process.execPath, argsPrefix: ['-e', 'process.exit(2)'], extraEnv: {} };
    const t = setup({ settings: { speech: 'kokoro' }, extra: { fakeEngines: { ...fakeEngineSet(fixtures), kokoro: dead } } });
    await ready(t);
    const lines = ['Primeira frase.', 'Segunda frase.', 'Terceira frase.', 'Quarta frase.'];
    for (const l of lines) expect(t.svc.speakRoutine(l)).toBe(true);
    await vi.waitFor(() => expect(t.piperLines()).toEqual(lines.map((l) => l.length)), { timeout: 15_000 });
    // the engine got every line; the audio of the last one may still be on its way
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThanOrEqual(lines.length), { timeout: 15_000 });
    expect(t.plays().every((p) => p.sampleRate === 22_050)).toBe(true);
    expect(t.last().engines.kokoro).toBe('error');
    expect(t.svc.voiceAvailable()).toBe(true);
  });

  it('the native addon is re-verified before every Kokoro start; a tampered one keeps Kokoro down and Piper speaks', async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-kok-src-'));
    dirs.push(src);
    const mk = (rel: string, data: string) => {
      fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
      fs.writeFileSync(path.join(src, rel), data);
    };
    mk('engines/kokoro-rt/sherpa-onnx-win-x64/sherpa-onnx.node', 'node');
    mk('engines/kokoro-rt/sherpa-onnx-node/sherpa-onnx.js', 'js');
    const { treeDigest } = await import('../../src/main/voice/engines');
    const base = { engine: 'kokoro' as const, role: 'kokoro' as const, label: 'x', url: 'https://github.com/x', kind: 'tgz' as const, bytes: 1, sha256: '0'.repeat(64) };
    const addonSpec: VoiceItemSpec = { ...base, id: 'kokoro-addon', dest: 'engines/kokoro-rt/sherpa-onnx-win-x64', exe: 'sherpa-onnx.node', treeSha256: await treeDigest(path.join(src, 'engines/kokoro-rt/sherpa-onnx-win-x64')) };
    const nodeSpec: VoiceItemSpec = { ...base, id: 'kokoro-node', dest: 'engines/kokoro-rt/sherpa-onnx-node', exe: 'sherpa-onnx.js', treeSha256: await treeDigest(path.join(src, 'engines/kokoro-rt/sherpa-onnx-node')) };
    const t2 = setup({ settings: { speech: 'kokoro' }, extra: { specs: [addonSpec, nodeSpec], fakeEngines: { ...fakeEngineSet(fixtures), kokoro: fakeKokoroCommand(fixtures) } } });
    fs.cpSync(path.join(src, 'engines'), path.join(t2.voiceDir, 'engines'), { recursive: true });
    await ready(t2);
    await vi.waitFor(() => expect(t2.kokoroStarts().length).toBe(1), { timeout: 10_000 });
    // tamper with the addon's folder, then make Kokoro restart (another voice stops it; the next start must re-verify)
    fs.writeFileSync(path.join(t2.voiceDir, 'engines/kokoro-rt/sherpa-onnx-win-x64/onnxruntime.dll'), 'planted');
    t2.svc.onRenderer({ type: 'voice_set', settings: { kokoroVoice: 'pm_alex' } });
    await vi.waitFor(() => expect(t2.last().engines.kokoro).toBe('error'), { timeout: 10_000 });
    expect(t2.kokoroStarts().length).toBe(1);
    expect(JSON.stringify(t2.events)).toContain('verify_failed');
    expect(t2.svc.speakRoutine('Pois não.')).toBe(true);
    await vi.waitFor(() => expect(t2.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(t2.plays()[0]!.sampleRate).toBe(22_050);
    expect(t2.kokoroLines()).toEqual([]);
  });

  it('voice_set: another Kokoro voice restarts the worker with that speaker id; going back to Piper stops using it', async () => {
    const t = withKokoro({ speech: 'kokoro' });
    await ready(t);
    await vi.waitFor(() => expect(t.kokoroStarts().length).toBe(1), { timeout: 10_000 });
    t.svc.onRenderer({ type: 'voice_set', settings: { kokoroVoice: 'pm_santa' } });
    await vi.waitFor(() => expect(t.kokoroStarts().length).toBe(2), { timeout: 10_000 });
    expect(sidOf(t.kokoroStarts()[1]!)).toBe('44');
    expect(t.kokoroStarts()[1]).not.toContain('--blend');
    expect(t.last().settings).toMatchObject({ speech: 'kokoro', kokoroVoice: 'pm_santa' });
    t.svc.onRenderer({ type: 'voice_set', settings: { speech: 'piper' } });
    await vi.waitFor(() => expect(t.last().settings.speech).toBe('piper'));
    expect(t.svc.speakRoutine('Pois não.')).toBe(true);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(t.plays().at(-1)!.sampleRate).toBe(22_050);
    expect(t.kokoroLines()).toEqual([]);
  });

  it('rate, pitch and effect: the voice is played lower, spoken faster to keep its pace, with the effect on every chunk; a change restarts the engine', async () => {
    const t = withKokoro({ speech: 'kokoro', kokoroVoice: 'jarbas_grave', speechPitch: -6, speechRobot: 0.5 });
    await ready(t);
    await vi.waitFor(() => expect(t.kokoroStarts().length).toBe(1), { timeout: 10_000 });
    const speedOf = (argv: string[]) => Number(argv[argv.indexOf('--speed') + 1]);
    expect(speedOf(t.kokoroStarts()[0]!)).toBeCloseTo(Math.SQRT2, 3);
    expect(t.svc.speakRoutine('Pois não.')).toBe(true);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(t.plays()[0]).toMatchObject({ sampleRate: Math.round(24_000 / Math.SQRT2), robot: 0.5 });
    // the effect alone is the player's: no restart; the rate is the engine's
    t.svc.onRenderer({ type: 'voice_set', settings: { speechRobot: 0 } });
    await vi.waitFor(() => expect(t.last().settings.speechRobot).toBe(0));
    expect(t.kokoroStarts().length).toBe(1);
    t.svc.onRenderer({ type: 'voice_set', settings: { speechPitch: 0, speechRate: 0.8 } });
    await vi.waitFor(() => expect(t.kokoroStarts().length).toBe(2), { timeout: 10_000 });
    expect(speedOf(t.kokoroStarts()[1]!)).toBe(0.8);
  });

  it('Piper takes the same rate and pitch', async () => {
    const t = setup({ settings: { speechPitch: -6 } });
    await ready(t);
    expect(t.svc.speakRoutine('Pois não.')).toBe(true);
    await vi.waitFor(() => expect(t.plays().length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(t.plays()[0]!.sampleRate).toBe(Math.round(22_050 / Math.SQRT2));
    expect(t.plays()[0]).not.toHaveProperty('robot');
  });
});

describe('VoiceService: waiting for a bridge', () => {
  const wait = { id: 'w1', bridge: 'hermes' as const, target: 'perfil-secreto', origin: 'brain' as const, state: 'waiting' as const, startedAt: 1, limitMs: 80_000 };
  const push = (t: T, over: Record<string, unknown> = {}) => t.svc.onPush({ type: 'bridge_wait', wait: { ...wait, ...over } });
  const START = 'Perguntei ao Hermes, estou esperando.';

  /** A spoken turn that the brain is working on. */
  async function spoken() {
    const t = setup();
    await ready(t);
    t.transcript('pergunta ao hermes se deu certo');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toHaveLength(1));
    t.svc.onPush({ type: 'brain_status', status: 'thinking' });
    return t;
  }

  it('the brain waiting in a spoken turn says the fixed phrase (no profile in it) and stops it when the wait ends', async () => {
    const t = await spoken();
    push(t);
    await vi.waitFor(() => expect(t.piperLines()).toHaveLength(1));
    const stops = () => t.toAudio.filter((m) => m.type === 'stop_playback').length;
    const before = stops();
    push(t, { state: 'done' });
    expect(stops()).toBe(before + 1);
  });

  it('a send the user clicked (origin user) and a typed turn say nothing', async () => {
    const t = await spoken();
    push(t, { origin: 'user' });
    const typed = setup();
    await ready(typed);
    typed.svc.onPush({ type: 'brain_status', status: 'thinking' });
    push(typed);
    await new Promise((r) => setTimeout(r, 100));
    expect(t.piperLines()).toEqual([]);
    expect(typed.piperLines()).toEqual([]);
  });

  it('a daemon disconnect ends the wait and its reminder', async () => {
    const clock = new FakeClock();
    const t = setup({ extra: { clock } });
    await ready(t);
    t.transcript('pergunta ao hermes');
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toHaveLength(1));
    t.svc.onPush({ type: 'brain_status', status: 'thinking' });
    push(t);
    await vi.waitFor(() => expect(t.piperLines()).toHaveLength(1));
    t.svc.onDaemonDisconnected();
    clock.advance(60_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(t.piperLines()).toHaveLength(1);
  });
});

/** The fast engine's double: answers from a queue (else `text`), and records its lifecycle and what it was asked. */
function fastDouble(text = 'abre o cloud code na pasta') {
  const d = {
    ready: false,
    gaveUp: false,
    starts: 0,
    stops: 0,
    text,
    fail: undefined as 'error' | 'timeout' | undefined,
    contexts: [] as { title: string; description: string; score: number }[],
    lengths: [] as number[],
    /** What a padded second hearing of an earlier clip (600 ms longer) says. */
    second: undefined as string | undefined,
    async start() {
      d.starts++;
      d.ready = true;
      return true;
    },
    async stop() {
      d.stops++;
      d.ready = false;
    },
    async transcribe(pcm: Int16Array, o: { context: { title: string; description: string; score: number } }) {
      d.contexts.push(o.context);
      const padded = d.second !== undefined && d.lengths.includes(pcm.length - 9600);
      d.lengths.push(pcm.length);
      return d.fail ? { ok: false as const, reason: d.fail } : { ok: true as const, text: padded ? d.second! : d.text };
    },
  };
  return d;
}

describe('the fast recognition engine ("Rápido")', () => {
  const FILES = { wasm: { 'mt-relaxed': 'a', mt: 'b', 'st-relaxed': 'c', st: 'd' }, model: 'm', vad: 'v' };
  const rapid = (fast: ReturnType<typeof fastDouble>, o: { whisper?: boolean; settings?: Record<string, unknown>; extra?: Partial<VoiceServiceOptions>; answerCard?: SetupOptions['answerCard'] } = {}) => {
    const set = fakeEngineSet(fixtures);
    const server = serverDouble();
    const t = setup({
      settings: { sttEngine: 'tinyasr', ...o.settings },
      ...(o.answerCard ? { answerCard: o.answerCard } : {}),
      extra: { fakeEngines: { ...set, ...(o.whisper === false ? { whisper: [], models: {} } : {}), tinyasr: FILES }, tinyAsr: fast, whisperServer: server as never, ...o.extra },
    });
    return Object.assign(t, { server });
  };
  const turn = async (t: T) => {
    clap(t);
    speak(t, 1);
  };

  it('hears the turn, spells the names right, and never starts the whisper server', async () => {
    const fast = fastDouble();
    const t = rapid(fast);
    await ready(t);
    expect(t.last().engines.whisper).toBe('ready');
    await turn(t);
    await vi.waitFor(() => expect(t.said).toEqual(['abre o Claude Code na pasta']));
    expect(fast.starts).toBeGreaterThan(0);
    expect(t.server.starts).toEqual([]);
    await vi.waitFor(() => expect(t.events.find((e) => e.event === 'turn')?.detail).toMatchObject({ model: 'tinyasr' }));
  });

  const openCard = (t: T) =>
    t.svc.onPush({ type: 'permission_card', card: { id: 'c1', number: 7, sessionId: 's1', tool: 'Bash', summary: 'pnpm test', style: 'balanced', createdAt: 1, expiresAt: 2, spoken: { agent: 'codex', asks: 'rodar um comando', voice: 'yes' } } } as ServerMessage);

  /** How many clips were heard again with 300 ms added on each side. */
  const heardAgain = (fast: ReturnType<typeof fastDouble>) => fast.lengths.filter((n, i) => fast.lengths.slice(0, i).includes(n - 9600)).length;
  const answering = (second: string) => {
    const answers: unknown[] = [];
    const fast = fastDouble('Senga');
    fast.second = second;
    const t = rapid(fast, { answerCard: async (a) => (answers.push(a), { notice: 'Autorizado.' }) });
    return { t, fast, answers };
  };

  it('a short answer to a card that reads as nothing is heard once more, with padding', async () => {
    const { t, fast, answers } = answering('Autorizo.');
    await ready(t);
    openCard(t);
    await vi.waitFor(() => expect(t.last()).toMatchObject({ phase: 'listening' }), { timeout: 10_000 });
    speak(t, 0.6);
    await vi.waitFor(() => expect(answers).toEqual([{ number: 7, yes: true, form: 'bound' }]), { timeout: 10_000 });
    expect(heardAgain(fast)).toBe(1);
  });

  it('the second hearing is used only when it is an answer', async () => {
    const { t, fast, answers } = answering('Abre a pasta.');
    await ready(t);
    openCard(t);
    await vi.waitFor(() => expect(t.last()).toMatchObject({ phase: 'listening' }), { timeout: 10_000 });
    speak(t, 0.6);
    await vi.waitFor(() => expect(heardAgain(fast)).toBe(1), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(answers).toEqual([]);
    expect(t.said).toEqual([]);
  });

  it('with no card waiting there is no second hearing', async () => {
    const fast = fastDouble('Senga');
    fast.second = 'Autorizo.';
    const t = rapid(fast);
    await ready(t);
    clap(t);
    speak(t, 0.6);
    await vi.waitFor(() => expect(t.said).toEqual(['Senga']));
    expect(heardAgain(fast)).toBe(0);
  });

  it('an empty text from real speech gets one whisper try when it is installed', async () => {
    const fast = fastDouble('');
    const t = rapid(fast);
    await ready(t);
    t.transcript('que horas são');
    await turn(t);
    await vi.waitFor(() => expect(t.said).toEqual(['que horas são']));
    expect(t.events.find((e) => e.event === 'turn')?.detail).toMatchObject({ model: 'small' });
  });

  it('a failed decode takes the same way out', async () => {
    const fast = fastDouble();
    fast.fail = 'error';
    const t = rapid(fast);
    await ready(t);
    t.transcript('que horas são');
    await turn(t);
    await vi.waitFor(() => expect(t.said).toEqual(['que horas são']));
  });

  it('without whisper an empty text is "não entendi": nothing is guessed', async () => {
    const fast = fastDouble('');
    const t = rapid(fast, { whisper: false });
    await ready(t);
    expect(t.last().engines.whisper).toBe('ready');
    await turn(t);
    await vi.waitFor(() => expect(t.events.some((e) => e.event === 'turn')).toBe(true));
    expect(t.said).toEqual([]);
    expect(t.events.find((e) => e.event === 'turn')?.detail).toMatchObject({ outcome: 'empty' });
  });

  it('the names of the sessions join the context', async () => {
    const fast = fastDouble();
    const t = rapid(fast);
    await ready(t);
    t.svc.onPush({ type: 'session_update', session: { id: 's1', title: 'Loja Virtual' } } as never);
    await turn(t);
    await vi.waitFor(() => expect(t.said.length).toBe(1));
    expect(fast.contexts.at(-1)).toMatchObject({ description: 'Loja Virtual', score: 9 });
  });

  it('back to "Preciso": the fast engine stops and the whisper server starts', async () => {
    const fast = fastDouble();
    const t = rapid(fast);
    await ready(t);
    t.svc.onRenderer({ type: 'voice_set', settings: { sttEngine: 'whisper' } });
    await vi.waitFor(() => expect(t.server.starts.length).toBe(1));
    expect(fast.ready).toBe(false);
  });

  it('settings written before it existed keep whisper: the fast engine never starts', async () => {
    const fast = fastDouble();
    const set = fakeEngineSet(fixtures);
    const t = setup({ extra: { fakeEngines: { ...set, tinyasr: FILES }, tinyAsr: fast } });
    await ready(t);
    expect(fast.starts).toBe(0);
    expect(t.last().settings.sttEngine).toBeUndefined();
  });

  it('turning the voice off stops it', async () => {
    const fast = fastDouble();
    const t = rapid(fast);
    await ready(t);
    t.svc.onRenderer({ type: 'voice_set', enabled: false });
    await vi.waitFor(() => expect(fast.ready).toBe(false));
  });
});
