import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES } from '../src/audio';
import {
  CONFIRM_REFUSED_NOTICE,
  type ControllerPorts,
  type ControllerSnapshot,
  ECHO_TAIL_MS,
  END_OF_PHRASE_MS,
  FOLLOW_UP_MS,
  FRAME_STALL_MS,
  MAX_TURN_MS,
  NO_VOICE_MS,
  PARTIAL_EVERY_SAMPLES,
  PARTIAL_WINDOW_SAMPLES,
  SPEECH_START_MS,
  type SegmenterLike,
  VoiceController,
  WAIT_REMINDER_MS,
  WHISPER_FINAL_MIN_TIMEOUT_MS,
  type WakeEvent,
  tailWindow,
  whisperTimeoutMs,
} from '../src/controller';
import type { PhraseEvent } from '../src/segmenter';
import { NOT_UNDERSTOOD } from '../src/tts';
import { FakeClock } from './fake-clock';

type PortName = keyof ControllerPorts;
type Call = { k: PortName; a: unknown[] };

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

/** Lets every pending promise continuation run. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

const FRAME_MS = (FRAME_SAMPLES / 16_000) * 1000; // 32 ms
const frames = (ms: number) => Math.ceil((ms * 16) / FRAME_SAMPLES);

interface SetupOptions {
  enable?: boolean;
  segmenter?: SegmenterLike;
  overrides?: Partial<ControllerPorts>;
}

function setup(o: SetupOptions = {}) {
  const clock = new FakeClock();
  const calls: Call[] = [];
  const partials: { pcm: Int16Array; signal: AbortSignal; d: Deferred<string> }[] = [];
  const finals: { pcm: Int16Array; signal: AbortSignal; d: Deferred<string>; info: { speechMs: number } }[] = [];
  const sends: { text: string; signal: AbortSignal; info: { followUp: boolean } | undefined; d: Deferred<{ notice?: string; handled?: true } | undefined> }[] = [];
  const states: ControllerSnapshot[] = [];
  /** Every spoken line with its source ('brain' | 'system'). */
  const sources: [string, string][] = [];
  const rec =
    (k: PortName) =>
    (...a: unknown[]) => {
      calls.push({ k, a });
    };
  const ports: ControllerPorts = {
    capture: rec('capture'),
    transcribePartial: (pcm, signal) => {
      calls.push({ k: 'transcribePartial', a: [pcm] });
      const d = deferred<string>();
      partials.push({ pcm, signal, d });
      return d.promise;
    },
    transcribeFinal: (pcm, signal, info) => {
      calls.push({ k: 'transcribeFinal', a: [pcm] });
      const d = deferred<string>();
      finals.push({ pcm, signal, d, info });
      return d.promise;
    },
    send: (text, signal, info) => {
      calls.push({ k: 'send', a: [text] });
      const d = deferred<{ notice?: string; handled?: true } | undefined>();
      sends.push({ text, signal, info, d });
      return d.promise;
    },
    speak: (text, source) => {
      calls.push({ k: 'speak', a: [text] });
      sources.push([text, source]);
    },
    stopSpeaking: rec('stopSpeaking'),
    onUserStop: rec('onUserStop'),
    brainStop: rec('brainStop'),
    playSound: rec('playSound'),
    focusWindow: rec('focusWindow'),
    setPlaybackActive: rec('setPlaybackActive'),
    audit: rec('audit'),
    onState: (s) => {
      states.push(s);
    },
    ...o.overrides,
  };
  const c = new VoiceController(ports, clock, o.segmenter ? { segmenter: o.segmenter } : {});
  if (o.enable ?? true) c.enable(true);
  const of = (k: PortName) => calls.filter((x) => x.k === k).map((x) => x.a);
  const clear = () => calls.splice(0);
  /** n VAD frames at probability p (one 32 ms frame each, the clock moving with them). */
  const feed = (n: number, p: number) => {
    for (let i = 0; i < n; i++) {
      c.frame(new Int16Array(FRAME_SAMPLES).fill(p > 0.5 ? 1000 : 10), p);
      clock.advance(FRAME_MS);
    }
  };
  const voice = (ms: number) => feed(frames(ms), 0.9);
  const silence = (ms: number) => feed(frames(ms), 0.05);
  return { c, clock, of, clear, partials, finals, sends, states, sources, feed, voice, silence };
}
type T = ReturnType<typeof setup>;

const clapWake: WakeEvent = { by: 'clap', peakDb: -10, outputDb: -120 };
const wordWake: WakeEvent = { by: 'word', peakDb: -10, outputDb: -120 };

/** Wake, 500 ms of voice, then the closing silence: the final transcription is running. */
function toFinal(t: T, wake: WakeEvent = clapWake) {
  t.c.wake(wake);
  t.voice(500);
  t.silence(END_OF_PHRASE_MS);
  return t.finals.at(-1)!;
}

/** A full spoken turn answered by the brain. */
async function answered(t: T, reply = 'São três da tarde.') {
  const f = toFinal(t);
  f.d.resolve('que horas são?');
  await flush();
  t.sends.at(-1)!.d.resolve(undefined);
  await flush();
  t.c.brainStatus('thinking');
  t.c.brainFinal(reply);
  t.c.brainStatus('idle');
}

describe('VoiceController — activation and the listening turn', () => {
  it('off until enabled; enabled = sleeping and watching', () => {
    const t = setup({ enable: false });
    expect(t.c.snapshot).toEqual({ phase: 'off', mic: 'off' });
    expect(t.c.wake(clapWake)).toBe(false);
    t.c.enable(true);
    expect(t.c.snapshot).toEqual({ phase: 'sleeping', mic: 'watching' });
    expect(t.states.at(-1)).toEqual({ phase: 'sleeping', mic: 'watching' });
  });

  it('a wake opens a turn: capture on, chime, focus, audit', () => {
    const t = setup();
    expect(t.c.wake(clapWake)).toBe(true);
    expect(t.c.snapshot).toEqual({ phase: 'listening', mic: 'listening' });
    expect(t.of('capture')).toEqual([[true]]);
    expect(t.of('playSound')).toEqual([['online']]);
    expect(t.of('focusWindow')).toHaveLength(1);
    expect(t.of('audit')).toEqual([['voice_wake', { by: 'clap' }]]);
    // already listening: a second wake changes nothing
    expect(t.c.wake({ ...clapWake, by: 'word' })).toBe(false);
    expect(t.of('playSound')).toHaveLength(1);
  });

  it('frames outside a turn are ignored (nothing is kept or transcribed)', () => {
    const t = setup();
    t.voice(2000);
    expect(t.of('transcribePartial')).toEqual([]);
    expect(t.of('transcribeFinal')).toEqual([]);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it(`no voice in ${NO_VOICE_MS} ms of audio → back to sleeping, nothing transcribed`, () => {
    const t = setup();
    t.c.wake(clapWake);
    t.feed(frames(NO_VOICE_MS) - 1, 0.05);
    expect(t.c.snapshot.phase).toBe('listening');
    t.feed(1, 0.05);
    expect(t.c.snapshot).toEqual({ phase: 'sleeping', mic: 'watching' });
    expect(t.of('capture')).toEqual([[true], [false]]);
    expect(t.of('transcribeFinal')).toEqual([]);
    expect(t.clock.pending).toBe(0);
  });

  it('the timing is sample-driven: wall time alone never closes a turn (only the stall watchdog)', () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(300);
    t.clock.advance(FRAME_STALL_MS - FRAME_MS - 1); // the last frame came one frame ago
    expect(t.c.snapshot.phase).toBe('listening');
    expect(t.of('transcribeFinal')).toEqual([]);
  });

  it(`closes the phrase ${END_OF_PHRASE_MS} ms of audio after the voice stops, with the whole turn audio`, () => {
    const t = setup();
    t.c.wake(clapWake);
    t.silence(96); // 3 frames of pre-roll before the voice: kept
    t.voice(512); // 16 frames
    t.feed(frames(END_OF_PHRASE_MS) - 1, 0.05);
    expect(t.of('transcribeFinal')).toEqual([]);
    t.feed(1, 0.05);
    expect(t.finals).toHaveLength(1);
    expect(t.finals[0]!.pcm.length).toBe(FRAME_SAMPLES * (3 + 16 + frames(END_OF_PHRASE_MS)));
    expect(t.c.snapshot).toEqual({ phase: 'thinking', mic: 'watching' });
    expect(t.of('capture').at(-1)).toEqual([false]);
  });

  it('voice coming back before 700 ms keeps the phrase open', () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(300);
    t.silence(600);
    t.voice(300);
    expect(t.finals).toHaveLength(0);
    t.silence(END_OF_PHRASE_MS);
    expect(t.finals).toHaveLength(1);
  });

  it(`closes at ${MAX_TURN_MS} ms of voice even if it never stops; speech after the cap is dropped`, () => {
    const t = setup();
    t.c.wake(clapWake);
    t.feed(frames(MAX_TURN_MS) - 1, 0.9);
    expect(t.finals).toHaveLength(0);
    t.feed(1, 0.9);
    expect(t.finals).toHaveLength(1);
    expect(t.finals[0]!.pcm.length).toBe((MAX_TURN_MS / 1000) * 16_000);
    expect(t.c.snapshot.mic).toBe('watching');
    t.voice(3000); // the user keeps talking: not captured, not a new turn
    expect(t.finals).toHaveLength(1);
    expect(t.of('capture')).toEqual([[true], [false]]);
  });

  it('a provisional pass every ~700 ms of voice, one at a time; stale, hallucinated and long partials are handled', async () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(PARTIAL_EVERY_SAMPLES / 16 - 100);
    expect(t.partials).toHaveLength(0);
    t.voice(200);
    expect(t.partials).toHaveLength(1);
    t.voice(1500);
    expect(t.partials).toHaveLength(1); // the first is still running
    t.partials[0]!.d.resolve(`[00:00:00.000 --> 00:00:01.000]  abre uma ${'x'.repeat(600)}`);
    await flush();
    expect(t.c.snapshot.partial!.length).toBeLessThanOrEqual(500);
    expect(t.c.snapshot.partial!.startsWith('abre uma')).toBe(true);
    t.voice(100);
    expect(t.partials).toHaveLength(2);
    expect(t.partials[1]!.pcm.length).toBeGreaterThan(t.partials[0]!.pcm.length);
    t.partials[1]!.d.resolve('Legendas pela comunidade Amara.org');
    await flush();
    expect(t.c.snapshot.partial).toBeUndefined();
    // a partial that comes back after the phrase closed is stale
    t.voice(1100);
    expect(t.partials).toHaveLength(3);
    t.silence(END_OF_PHRASE_MS);
    t.partials[2]!.d.resolve('tarde demais');
    await flush();
    expect(t.c.snapshot.partial).toBeUndefined();
    expect(t.c.snapshot.phase).toBe('thinking');
  });

  it('a failed or hung provisional pass is skipped; the slot frees after its timeout', async () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(1100);
    expect(t.partials).toHaveLength(1);
    t.partials[0]!.d.reject(new Error('tiny crashed'));
    await flush();
    expect(t.c.snapshot).toMatchObject({ phase: 'listening' });
    expect(t.c.snapshot.lastError).toBeUndefined();
    t.voice(1100);
    expect(t.partials).toHaveLength(2);
    // hung: 3× its audio + 5 s later the next one may go (the user keeps talking meanwhile)
    const hungMs = 3 * Math.ceil((t.partials[1]!.pcm.length / 16_000) * 1000) + 5000;
    t.voice(hungMs - 1000);
    await flush();
    t.voice(64);
    expect(t.partials).toHaveLength(2);
    t.voice(1000);
    await flush();
    t.voice(64);
    expect(t.partials).toHaveLength(3);
  });

  it('scripted segmenter: reset on every turn, events drive the turn', async () => {
    const script: (PhraseEvent | undefined)[] = [];
    let resets = 0;
    const seg: SegmenterLike = {
      push: () => script.shift(),
      reset: () => {
        resets++;
      },
    };
    const t = setup({ segmenter: seg });
    t.c.wake(clapWake);
    expect(resets).toBeGreaterThanOrEqual(1);
    const before = resets;
    script.push(undefined, { kind: 'voice', start: 0 }, undefined, { kind: 'phrase', start: 0, end: 1024, reason: 'silence' });
    t.feed(4, 0.5);
    expect(t.finals).toHaveLength(1);
    expect(t.finals[0]!.pcm.length).toBe(4 * FRAME_SAMPLES);
    t.finals[0]!.d.resolve('abre o terminal');
    await flush();
    t.c.wake(clapWake);
    expect(resets).toBe(before + 1);
    script.push({ kind: 'idle' });
    t.feed(1, 0);
    expect(t.c.snapshot).toMatchObject({ phase: 'thinking', mic: 'watching' }); // the first phrase's send is pending
    expect(t.finals).toHaveLength(1);
  });

  it('a turn whose audio stops arriving is closed by the watchdog (error, mic back to watching); the next wake clears it', () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(200);
    t.clock.advance(FRAME_STALL_MS);
    expect(t.c.snapshot).toMatchObject({ phase: 'error', mic: 'watching', lastError: 'audio_stalled' });
    expect(t.of('capture').at(-1)).toEqual([false]);
    expect(t.finals).toHaveLength(0);
    expect(t.c.wake(clapWake)).toBe(true);
    expect(t.c.snapshot).toEqual({ phase: 'listening', mic: 'listening' });
  });
});

describe('VoiceController — the final transcript', () => {
  it('a clean final goes to send and shows as heard; voice_turn audits counts only', async () => {
    const t = setup();
    const f = toFinal(t);
    f.d.resolve(' Abre o terminal.\n');
    await flush();
    expect(t.of('send')).toEqual([['Abre o terminal.']]);
    expect(t.c.snapshot).toMatchObject({ phase: 'thinking', heard: 'Abre o terminal.' });
    expect(t.of('audit').find((a) => a[0] === 'voice_turn')).toEqual(['voice_turn', expect.objectContaining({ chars: 'Abre o terminal.'.length, ms: expect.any(Number) })]);
  });

  // --- hotfix voz-turno: diagnostic numbers on every turn outcome (codes and numbers only, never audio or text) ---

  const turnAudits = (t: T) => t.of('audit').filter((a) => a[0] === 'voice_turn').map((a) => a[1] as Record<string, unknown>);

  it('voice_turn carries endReason, voiceMs, audioMs, outcome, chars, whisperMs and partials (ok)', async () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(1400); // one provisional pass (still in flight when the phrase closes)
    expect(t.partials).toHaveLength(1);
    t.silence(END_OF_PHRASE_MS);
    const f = t.finals[0]!;
    t.clock.advance(1234);
    f.d.resolve(' Abre o terminal.\n');
    await flush();
    const [d] = turnAudits(t);
    expect(d).toEqual({
      chars: 'Abre o terminal.'.length,
      ms: expect.any(Number),
      endReason: 'silence',
      voiceMs: 1408, // 44 frames of 32 ms
      audioMs: Math.ceil((f.pcm.length / 16_000) * 1000),
      outcome: 'ok',
      // the final started on the closing frame (one frame before silence() returned)
      whisperMs: FRAME_MS + 1234,
      partials: 1,
    });
    for (const v of Object.values(d!)) expect(typeof v === 'number' || ['silence', 'ok'].includes(v as string)).toBe(true);
  });

  it('the final pass is told the audio from the speech start (the fast-decoding decision), not the leading wait', () => {
    const t = setup();
    t.c.wake(clapWake);
    t.silence(5000); // a long wait before speaking
    t.voice(640); // 20 frames
    t.silence(END_OF_PHRASE_MS);
    const f = t.finals[0]!;
    const totalMs = (f.pcm.length / 16_000) * 1000;
    expect(totalMs).toBeGreaterThan(6000);
    // the voice and the silence that closed the phrase, never the 5 s before it
    expect(f.info.speechMs).toBeGreaterThanOrEqual(640 + END_OF_PHRASE_MS - 32);
    expect(f.info.speechMs).toBeLessThanOrEqual(640 + END_OF_PHRASE_MS + 100);
    // spoken right after the wake: the whole turn
    const u = setup();
    u.c.wake(clapWake);
    u.voice(640);
    u.silence(END_OF_PHRASE_MS);
    const g = u.finals[0]!;
    expect(g.info.speechMs).toBe(Math.ceil((g.pcm.length / 16_000) * 1000));
  });

  it('voice_turn is audited on the failure and empty branches too (timeout / error / empty / hallucination; endReason max)', async () => {
    const cases: [string, (f: T['finals'][number], t: T) => void, string][] = [
      ['error', (f) => f.d.reject(new Error('whisper exit 1')), 'error'],
      ['timeout', (_f, t) => t.clock.advance(WHISPER_FINAL_MIN_TIMEOUT_MS), 'timeout'],
      ['empty', (f) => f.d.resolve('[BLANK_AUDIO]\n'), 'empty'],
      ['blank', (f) => f.d.resolve(''), 'empty'],
      ['hallucination', (f) => f.d.resolve('Legendas pela comunidade Amara.org\n'), 'hallucination'],
    ];
    for (const [label, end, outcome] of cases) {
      const t = setup();
      const f = toFinal(t);
      end(f, t);
      await flush();
      expect(turnAudits(t), label).toEqual([
        {
          chars: 0,
          ms: expect.any(Number),
          endReason: 'silence',
          voiceMs: 512,
          audioMs: Math.ceil((f.pcm.length / 16_000) * 1000),
          outcome,
          // from the closing frame to the outcome: the timer's budget, or the frame toFinal fed after it
          whisperMs: outcome === 'timeout' ? WHISPER_FINAL_MIN_TIMEOUT_MS : FRAME_MS,
          // one provisional pass came due 1 s into the turn (during the closing silence)
          partials: 1,
        },
      ]);
      expect(t.of('speak'), label).toEqual([[NOT_UNDERSTOOD]]);
    }
    // a phrase cut by the 20 s cap says so
    const t = setup();
    t.c.wake(clapWake);
    t.feed(frames(MAX_TURN_MS), 0.9);
    t.finals[0]!.d.resolve('');
    await flush();
    expect(turnAudits(t)).toEqual([expect.objectContaining({ endReason: 'max', outcome: 'empty', voiceMs: MAX_TURN_MS, chars: 0 })]);
  });

  it('a wake that hears no voice is audited as endReason idle (a follow-up window that lapses is not)', async () => {
    const t = setup();
    t.c.wake(clapWake);
    t.feed(frames(NO_VOICE_MS), 0.05);
    expect(turnAudits(t)).toEqual([{ chars: 0, ms: expect.any(Number), endReason: 'idle', voiceMs: 0, audioMs: NO_VOICE_MS, outcome: 'empty', whisperMs: 0, partials: 0 }]);
    // a mute or a disable mid-turn is no outcome: nothing more is audited
    t.c.wake(clapWake);
    t.voice(300);
    t.c.setMuted(true);
    expect(turnAudits(t)).toHaveLength(1);
    // the follow-up window after a spoken answer lapses without voice: only the answered turn is audited
    const u = setup();
    await answered(u);
    u.c.speechBusy(true);
    u.c.speechBusy(false);
    expect(u.c.snapshot.phase).toBe('listening');
    u.feed(frames(FOLLOW_UP_MS), 0.05);
    expect(u.c.snapshot.phase).toBe('sleeping');
    expect(turnAudits(u).map((d) => d.outcome)).toEqual(['ok']);
  });

  it('a spoken confirmation is sent only as "confirmo N" in digits', async () => {
    for (const [said, sent] of [
      [' Confirmo três.\n', 'confirmo 3'],
      ['recuso 12', 'recuso 12'],
      ['Confirmo #4!', 'confirmo 4'],
    ] as const) {
      const t = setup();
      toFinal(t).d.resolve(said);
      await flush();
      expect(t.of('send')).toEqual([[sent]]);
      expect(t.of('speak')).toEqual([]);
    }
  });

  it('a spoken "permite" is sent as the fixed word, and "permite tudo" stays conversation', async () => {
    for (const [said, sent] of [
      ['Permite.', 'permite'],
      [' permito! ', 'permite'],
      ['permite tudo', 'permite tudo'],
    ] as const) {
      const t = setup();
      toFinal(t).d.resolve(said);
      await flush();
      expect(t.of('send'), said).toEqual([[sent]]);
    }
  });

  it('a confirm-like utterance that is not the exact form is never sent: fixed notice, audited as confirm_refused', async () => {
    for (const said of [
      'confirmo três destrutivo',
      'Confirmo 3 destrutivo.',
      'confirmo 25',
      'confirmo vinte e um',
      'confirmo 3 agora',
      'jarbas confirmo 3 agora',
      'ei Jarbas, recuso dois, pode',
      'Recuso, dois.',
      'confirmo',
    ]) {
      const t = setup();
      toFinal(t).d.resolve(said);
      await flush();
      expect(t.of('send'), said).toEqual([]);
      expect(t.of('speak'), said).toEqual([[CONFIRM_REFUSED_NOTICE]]);
      expect(t.of('audit').filter((a) => a[0] === 'voice_local_command'), said).toEqual([['voice_local_command', { command: 'confirm_refused' }]]);
    }
  });

  it('fix voz-real: the leading wake word a word wake\'s turn carries is stripped before the cascade (brain, local, confirm)', async () => {
    for (const [said, heard, sent] of [
      ['Jarbas, que dia é hoje?', 'Que dia é hoje?', 'Que dia é hoje?'],
      ['Jarbas. Que horas são?', 'Que horas são?', 'Que horas são?'],
      ['Jarvis, que dia é hoje?', 'Que dia é hoje?', 'Que dia é hoje?'],
      // a spoken confirmation after the wake word ("Jarbas. <pause> confirmo três"): still only the exact form
      ['Jarbas. Confirmo três.', 'Confirmo três.', 'confirmo 3'],
      ['ei Jarbas, recuso dois', 'Recuso dois', 'recuso 2'],
      // review r1: Portuguese words that merely look like the wake word are never stripped (meaning kept)
      ['Jamais apague esses arquivos', 'Jamais apague esses arquivos', 'Jamais apague esses arquivos'],
      ['Jamais confirmo três', 'Jamais confirmo três', 'Jamais confirmo três'],
      ['Juras que terminou?', 'Juras que terminou?', 'Juras que terminou?'],
      ['Jantas comigo?', 'Jantas comigo?', 'Jantas comigo?'],
      ['Jarras de vidro', 'Jarras de vidro', 'Jarras de vidro'],
      ['Jаrbas, que dia é hoje?', 'Jаrbas, que dia é hoje?', 'Jаrbas, que dia é hoje?'],
    ] as const) {
      const t = setup();
      toFinal(t, wordWake).d.resolve(said);
      await flush();
      expect(t.of('send'), said).toEqual([[sent]]);
      expect(t.c.snapshot.heard, said).toBe(heard);
    }
    // the wake word alone: nothing was asked — "não entendi", audited as empty
    const t = setup();
    toFinal(t, wordWake).d.resolve('Jarbas.');
    await flush();
    expect(t.of('send')).toEqual([]);
    expect(t.of('speak')).toEqual([[NOT_UNDERSTOOD]]);
    expect(t.of('audit').filter((a) => a[0] === 'voice_turn').map((a) => (a[1] as { outcome: string }).outcome)).toEqual(['empty']);
  });

  it('review r1: a clap wake\'s or a follow-up\'s turn is never stripped (only a word wake carries the wake word)', async () => {
    const t = setup();
    toFinal(t, clapWake).d.resolve('Jarbas, que dia é hoje?');
    await flush();
    expect(t.of('send')).toEqual([['Jarbas, que dia é hoje?']]);
    expect(t.c.snapshot.heard).toBe('Jarbas, que dia é hoje?');
    // the follow-up window after a word wake's answer: a turn of its own, not stripped either
    const f = setup();
    toFinal(f, wordWake).d.resolve('Jarbas, que horas são?');
    await flush();
    expect(f.of('send')).toEqual([['Que horas são?']]);
    f.sends.at(-1)!.d.resolve(undefined);
    await flush();
    f.c.brainStatus('thinking');
    f.c.brainFinal('três horas');
    f.c.brainStatus('idle');
    f.c.speechBusy(true);
    f.c.speechBusy(false);
    expect(f.c.snapshot.phase).toBe('listening');
    f.voice(500);
    f.silence(END_OF_PHRASE_MS);
    f.finals.at(-1)!.d.resolve('Jarbas, e amanhã?');
    await flush();
    expect(f.of('send').at(-1)).toEqual(['Jarbas, e amanhã?']);
  });

  it('review r1: pre-roll frames count only at the head of a word wake\'s turn — a clap\'s, a follow-up\'s or a late one is dropped', () => {
    const run = (open: (t: T) => void, pres: ('pre' | 'live')[]) => {
      const pushed: (boolean | undefined)[] = [];
      const seg: SegmenterLike = {
        push: (_p, _n, pre) => {
          pushed.push(pre);
          return undefined;
        },
        reset: () => {},
      };
      const t = setup({ segmenter: seg });
      open(t);
      for (const k of pres) t.c.frame(new Int16Array(FRAME_SAMPLES), 0.9, k === 'pre');
      return pushed;
    };
    expect(run((t) => t.c.wake(wordWake), ['pre', 'pre', 'live', 'pre', 'live'])).toEqual([true, true, false, false]);
    expect(run((t) => t.c.wake(clapWake), ['pre', 'pre', 'live'])).toEqual([false]);
    // the clap's turn audio holds only its live frame
    const t = setup();
    t.c.wake(clapWake);
    t.c.frame(new Int16Array(FRAME_SAMPLES).fill(7), 0.9, true);
    t.voice(500);
    t.silence(END_OF_PHRASE_MS);
    expect(t.finals.at(-1)!.pcm.includes(7)).toBe(false);
  });

  it('fix voz-real: pre-roll frames reach the segmenter flagged; their audio is part of the phrase', () => {
    const pushed: [number, number | undefined, boolean | undefined][] = [];
    const seg: SegmenterLike = {
      push: (p, n, pre) => {
        pushed.push([p, n, pre]);
        return undefined;
      },
      reset: () => {},
    };
    const t = setup({ segmenter: seg });
    t.c.wake({ by: 'word', peakDb: -20, outputDb: -120 });
    t.c.frame(new Int16Array(FRAME_SAMPLES), 0.9, true);
    t.c.frame(new Int16Array(FRAME_SAMPLES), 0.8);
    expect(pushed).toEqual([
      [0.9, FRAME_SAMPLES, true],
      [0.8, FRAME_SAMPLES, false],
    ]);
  });

  it('conversation that merely mentions confirming still goes to the brain', async () => {
    const t = setup();
    toFinal(t).d.resolve('confirma pra mim se o build passou');
    await flush();
    expect(t.of('send')).toEqual([['confirma pra mim se o build passou']]);
  });

  it('a hallucinated or empty final never reaches send: "não entendi" once, and no continuous window', async () => {
    for (const raw of ['Legendas pela comunidade Amara.org\n', '[BLANK_AUDIO]\n', '']) {
      const t = setup();
      toFinal(t).d.resolve(raw);
      await flush();
      expect(t.of('send')).toEqual([]);
      expect(t.of('speak')).toEqual([[NOT_UNDERSTOOD]]);
      t.c.speechBusy(true);
      t.c.speechBusy(false);
      expect(t.c.snapshot).toEqual({ phase: 'sleeping', mic: 'watching' });
      expect(t.of('capture').filter((a) => a[0] === true)).toHaveLength(1);
    }
  });

  it('whisper failure → error with a code, "não entendi, repete?" spoken, nothing sent; the next wake clears it', async () => {
    const t = setup();
    toFinal(t).d.reject(new Error('whisper exit 1'));
    await flush();
    expect(t.of('speak')).toEqual([[NOT_UNDERSTOOD]]);
    expect(t.of('send')).toEqual([]);
    expect(t.c.snapshot).toMatchObject({ phase: 'error', lastError: 'transcribe_failed' });
    t.c.wake(clapWake);
    expect(t.c.snapshot).toEqual({ phase: 'listening', mic: 'listening' });
  });

  it('whisper timeout (one shared function): partials 3× the audio + 5 s; the final max(3× + 5 s, 20 s)', () => {
    expect(WHISPER_FINAL_MIN_TIMEOUT_MS).toBe(20_000);
    expect(whisperTimeoutMs(0, 'partial')).toBe(5000);
    expect(whisperTimeoutMs(16_000, 'partial')).toBe(8000);
    // a command-length turn: the GPU's first-call model load (medium: seconds) must not turn it into "não entendi"
    expect(whisperTimeoutMs(0, 'final')).toBe(20_000);
    expect(whisperTimeoutMs(16_000, 'final')).toBe(20_000);
    expect(whisperTimeoutMs(5 * 16_000, 'final')).toBe(20_000);
    // a long one: 3× + 5 s above the floor
    expect(whisperTimeoutMs(10 * 16_000, 'final')).toBe(35_000);
    expect(whisperTimeoutMs(10 * 16_000, 'partial')).toBe(35_000);
    expect(whisperTimeoutMs(16_001, 'partial')).toBe(8001);
  });

  it('the final pass times out after max(3× the audio + 5 s, 20 s); a late result is ignored', async () => {
    const t = setup();
    const f = toFinal(t);
    const audioMs = Math.ceil((f.pcm.length / 16_000) * 1000);
    expect(3 * audioMs + 5000).toBeLessThan(20_000);
    // the call started on the closing frame, one frame before toFinal returned
    t.clock.advance(20_000 - FRAME_MS - 1);
    await flush();
    expect(t.c.snapshot).toEqual({ phase: 'thinking', mic: 'watching' });
    t.clock.advance(1);
    await flush();
    expect(t.c.snapshot).toMatchObject({ phase: 'error', lastError: 'transcribe_timeout' });
    expect(t.of('speak')).toEqual([[NOT_UNDERSTOOD]]);
    f.d.resolve('abre o terminal');
    await flush();
    expect(t.of('send')).toEqual([]);
  });

  it('local commands never go to the brain', async () => {
    const t = setup();
    t.c.brainFinal('resposta antiga');
    t.clear();
    toFinal(t).d.resolve('Parar.');
    await flush();
    expect(t.of('stopSpeaking')).toHaveLength(1);
    toFinal(t).d.resolve('jarbas, cancela');
    await flush();
    expect(t.of('brainStop')).toHaveLength(1);
    toFinal(t).d.resolve('Repete.');
    await flush();
    expect(t.of('speak').at(-1)).toEqual(['resposta antiga']);
    expect(t.of('send')).toEqual([]);
    expect(t.of('audit').filter((a) => a[0] === 'voice_local_command').map((a) => a[1])).toEqual([{ command: 'parar' }, { command: 'cancela' }, { command: 'repete' }]);
  });

  it('"cancela" while an answer is pending: brain_stop, and the late answer opens no window', async () => {
    const t = setup();
    toFinal(t).d.resolve('roda os testes');
    await flush();
    t.sends[0]!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    toFinal(t).d.resolve('cancela');
    await flush();
    expect(t.of('brainStop')).toHaveLength(1);
    t.c.setSpeakTyped(false);
    t.c.brainFinal('resultado dos testes');
    expect(t.of('speak')).toEqual([]);
  });

  it('a wake while the final pass runs is refused (no chime); the phrase is still sent', async () => {
    const t = setup();
    const f = toFinal(t);
    expect(t.c.wake(clapWake)).toBe(false);
    expect(t.of('playSound')).toHaveLength(1);
    expect(t.of('capture').filter((a) => a[0] === true)).toHaveLength(1);
    f.d.resolve('abre o terminal');
    await flush();
    expect(t.of('send')).toEqual([['abre o terminal']]);
    // while the brain answers, a wake is welcome again ("cancela")
    expect(t.c.wake(clapWake)).toBe(true);
  });

  it('a superseded send that fails still shows send_failed', async () => {
    const t = setup();
    toFinal(t).d.resolve('abre o terminal');
    await flush();
    toFinal(t).d.resolve('e o navegador');
    await flush();
    expect(t.of('send')).toEqual([['abre o terminal'], ['e o navegador']]);
    t.sends[0]!.d.reject(new Error('sem conexão'));
    await flush();
    expect(t.c.snapshot).toMatchObject({ lastError: 'send_failed', detail: 'não enviado' });
  });

  it('"confirmo3 destrutivo" (no space) is a refused confirmation too', async () => {
    for (const said of ['confirmo3 destrutivo', 'Recuso#2 já', 'confirmotres']) {
      const t = setup();
      toFinal(t).d.resolve(said);
      await flush();
      expect(t.of('send'), said).toEqual([]);
      expect(t.of('speak'), said).toEqual([[CONFIRM_REFUSED_NOTICE]]);
    }
  });

  it('send failure (daemon down) → error "não enviado", the text stays as heard; the next wake clears it', async () => {
    const t = setup();
    toFinal(t).d.resolve('abre o terminal');
    await flush();
    t.sends[0]!.d.reject(new Error('sem conexão com o Jarbas'));
    await flush();
    expect(t.c.snapshot).toMatchObject({ phase: 'error', heard: 'abre o terminal', detail: 'não enviado', lastError: 'send_failed' });
    t.c.wake(clapWake);
    expect(t.c.snapshot.detail).toBeUndefined();
    expect(t.c.snapshot.lastError).toBeUndefined();
  });

  it('a failed send is over when the NEXT send works: the phase recovers by itself, without a new wake', async () => {
    const t = setup();
    toFinal(t).d.resolve('abre o terminal');
    await flush();
    t.sends[0]!.d.reject(new Error('sem conexão com o Jarbas'));
    await flush();
    expect(t.c.snapshot).toMatchObject({ phase: 'error', lastError: 'send_failed' });
    // the user speaks again (a turn is open: the phase reads listening; the error is still the standing one) and that send works
    toFinal(t).d.resolve('e o navegador');
    await flush();
    t.sends[1]!.d.resolve(undefined);
    await flush();
    expect(t.c.snapshot.lastError).toBeUndefined();
    expect(t.c.snapshot.detail).toBeUndefined();
    expect(t.c.snapshot.phase).not.toBe('error');
  });

  it('the brain working again (thinking) clears a "não enviado" from the time it could not start', async () => {
    const t = setup();
    toFinal(t).d.resolve('abre o terminal');
    await flush();
    t.sends[0]!.d.reject(new Error('sem conexão com o Jarbas'));
    await flush();
    expect(t.c.snapshot.phase).toBe('error');
    t.c.brainStatus('thinking');
    expect(t.c.snapshot.lastError).toBeUndefined();
    expect(t.c.snapshot.phase).not.toBe('error');
  });

  it('brain thinking does not clear other errors (a failed transcription stays until the next turn)', async () => {
    const t = setup();
    const f = toFinal(t);
    f.d.reject(new Error('whisper caiu'));
    await flush();
    expect(t.c.snapshot).toMatchObject({ lastError: 'transcribe_failed' });
    t.c.brainStatus('thinking');
    expect(t.c.snapshot.lastError).toBe('transcribe_failed');
  });

  it('a send port that throws synchronously is caught the same way', async () => {
    const t = setup({
      overrides: {
        send: () => {
          throw new Error('bridge gone');
        },
      },
    });
    toFinal(t).d.resolve('abre o terminal');
    await flush();
    expect(t.c.snapshot).toMatchObject({ phase: 'error', lastError: 'send_failed' });
  });
});

describe('VoiceController — speaking, continuous conversation, echo gate, barge-in', () => {
  it('the answer to a spoken turn is spoken; afterwards an 8 s window opens without the chime', async () => {
    const t = setup();
    await answered(t);
    expect(t.of('speak')).toEqual([['São três da tarde.']]);
    t.c.speechBusy(true);
    expect(t.c.snapshot).toMatchObject({ phase: 'speaking', mic: 'watching' });
    expect(t.of('setPlaybackActive')).toEqual([[true]]);
    t.c.speechBusy(false);
    expect(t.of('setPlaybackActive')).toEqual([[true], [false]]);
    expect(t.c.snapshot).toMatchObject({ phase: 'listening', mic: 'listening' });
    expect(t.of('playSound')).toHaveLength(1); // only the first wake
    expect(t.of('audit').filter((a) => a[0] === 'voice_wake')).toHaveLength(1);
    t.feed(frames(FOLLOW_UP_MS), 0.05);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it('the follow-up window is a full turn: voice there is transcribed and sent', async () => {
    const t = setup();
    await answered(t);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    t.voice(400);
    t.silence(END_OF_PHRASE_MS);
    expect(t.finals).toHaveLength(2);
    t.finals[1]!.d.resolve('e amanhã?');
    await flush();
    expect(t.of('send').at(-1)).toEqual(['e amanhã?']);
  });

  /** The follow-up window after an answer that was followed by the phrase of request `n` (the last thing Jarbas said). */
  async function windowAfterRequest(n: number, o: { risk?: unknown } = {}) {
    const t = setup();
    await answered(t);
    t.c.request({ number: n, action: 'spawn_session', ...(o.risk !== undefined ? { risk: o.risk } : {}) });
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    t.voice(400);
    t.silence(END_OF_PHRASE_MS);
    return t;
  }

  it('a bare "sim" / "não" in the follow-up window is bound to the request Jarbas announced: `confirmo N` / `recuso N`', async () => {
    for (const [said, sent] of [
      ['Sim.', 'confirmo 7'],
      [' pode! ', 'confirmo 7'],
      ['Manda ver', 'confirmo 7'],
      ['confirmo', 'confirmo 7'],
      ['Não.', 'recuso 7'],
      ['recusa', 'recuso 7'],
      ['sim senhor', 'sim senhor'],
    ] as const) {
      const t = await windowAfterRequest(7);
      t.finals[1]!.d.resolve(said);
      await flush();
      expect(t.of('send').at(-1), said).toEqual([sent]);
      expect(t.sends[1]!.info, said).toEqual({ followUp: true });
    }
    // a plain wake turn: "sim" is sent as the transcript (the daemon will not take it for a confirmation)
    const t = setup();
    toFinal(t).d.resolve('sim');
    await flush();
    expect(t.of('send')).toEqual([['sim']]);
    // and "confirmo" alone outside the window is still refused locally with the fixed notice
    const u = setup();
    toFinal(u).d.resolve('confirmo');
    await flush();
    expect(u.of('send')).toEqual([]);
    expect(u.of('speak')).toEqual([[CONFIRM_REFUSED_NOTICE]]);
  });

  it('a bare "sim" after an ordinary answer (no request announced) is conversation, never a confirmation', async () => {
    const t = setup();
    await answered(t);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    t.voice(400);
    t.silence(END_OF_PHRASE_MS);
    t.finals[1]!.d.resolve('sim');
    await flush();
    expect(t.of('send').at(-1)).toEqual(['sim']);
  });

  it('what Jarbas said after the request wins: a stale card plus an unrelated question never turns "sim" into a confirmation', async () => {
    const t = setup();
    await answered(t);
    t.c.request({ number: 7, action: 'spawn_session' });
    t.c.brainFinal('Amanhã faz sol.');
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    t.voice(400);
    t.silence(END_OF_PHRASE_MS);
    t.finals[1]!.d.resolve('sim');
    await flush();
    expect(t.of('send').at(-1)).toEqual(['sim']);
  });

  it('request A expires and B arrives as a card (never spoken): a bare "sim" approves nothing', async () => {
    const t = setup();
    await answered(t);
    t.c.request({ number: 7, action: 'spawn_session' });
    t.c.expired(7);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    t.voice(400);
    t.silence(END_OF_PHRASE_MS);
    t.finals[1]!.d.resolve('sim');
    await flush();
    expect(t.of('send').at(-1)).toEqual(['sim']);
  });

  it('a request announced while the user is already answering is not what that "sim" means', async () => {
    const t = await windowAfterRequest(7);
    // B is announced while the window listens: held, and it is not what the turn that already opened answers
    t.c.request({ number: 8, action: 'spawn_session' });
    t.finals[1]!.d.resolve('sim');
    await flush();
    expect(t.of('send').at(-1)).toEqual(['confirmo 7']);
  });

  it('a request with risk is announced as click-only: a bare "sim" is not bound to it', async () => {
    const t = await windowAfterRequest(7, { risk: { kind: 'destructive' } });
    t.finals[1]!.d.resolve('sim');
    await flush();
    expect(t.of('send').at(-1)).toEqual(['sim']);
  });

  it('send tells the channel: a turn opened by a wake is not a follow-up, the one opened by the follow-up window is', async () => {
    const t = setup();
    await answered(t);
    expect(t.sends[0]!.info).toEqual({ followUp: false });
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    t.voice(400);
    t.silence(END_OF_PHRASE_MS);
    t.finals[1]!.d.resolve('e amanhã?');
    await flush();
    expect(t.sends[1]!.info).toEqual({ followUp: true });
    // a new wake after that is a plain turn again
    t.sends[1]!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainFinal('amanhã sol');
    t.c.brainStatus('idle');
    t.c.stopSpeaking();
    t.c.wake(clapWake);
    t.voice(500);
    t.silence(END_OF_PHRASE_MS);
    t.finals[2]!.d.resolve('valeu');
    await flush();
    expect(t.sends[2]!.info).toEqual({ followUp: false });
  });

  it('a silent answer (brainSilent) speaks nothing and does not open the follow-up window again', async () => {
    const t = setup();
    toFinal(t).d.resolve('e aí o jogo foi adiado');
    await flush();
    t.sends[0]!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainSilent();
    t.c.brainStatus('idle');
    expect(t.of('speak')).toEqual([]);
    expect(t.c.snapshot).toMatchObject({ phase: 'sleeping', mic: 'watching' });
    t.feed(frames(FOLLOW_UP_MS), 0.05);
    expect(t.of('speak')).toEqual([]);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it('a silent final answer after a notify_user line was already spoken still opens no follow-up window', async () => {
    const t = setup();
    toFinal(t).d.resolve('abre o projeto jarbas');
    await flush();
    t.sends[0]!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainFinal('Abrindo o projeto.'); // notify_user mid-run: spoken as part of the answer
    expect(t.of('speak')).toHaveLength(1);
    t.c.brainSilent(); // the final answer is the silence marker
    t.c.brainStatus('idle');
    t.c.speechBusy(true);
    t.c.speechBusy(false); // the notify line finishes playing
    expect(t.c.snapshot).toMatchObject({ phase: 'sleeping', mic: 'watching' });
    t.feed(frames(FOLLOW_UP_MS), 0.05);
    expect(t.of('speak')).toHaveLength(1);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it('a silent answer that comes before brain_say resolves also ends the turn without a window', async () => {
    const t = setup();
    toFinal(t).d.resolve('conversa de outra pessoa');
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainSilent();
    t.c.brainStatus('idle');
    t.sends[0]!.d.resolve(undefined);
    await flush();
    expect(t.of('speak')).toEqual([]);
    expect(t.c.snapshot).toMatchObject({ phase: 'sleeping', mic: 'watching' });
  });

  it('a silent answer in a follow-up window returns to watching: no second window, nothing spoken', async () => {
    const t = setup();
    await answered(t);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    t.voice(400);
    t.silence(END_OF_PHRASE_MS);
    t.finals[1]!.d.resolve('e a TV falando ao fundo');
    await flush();
    t.sends[1]!.d.resolve(undefined);
    await flush();
    const spoken = t.of('speak').length;
    t.c.brainStatus('thinking');
    t.c.brainSilent();
    t.c.brainStatus('idle');
    expect(t.of('speak')).toHaveLength(spoken);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it('brainSilent with no spoken turn awaiting an answer (typed text, nothing sent) does nothing', () => {
    const t = setup();
    const before = t.c.snapshot;
    t.c.brainStatus('thinking');
    t.c.brainSilent();
    t.c.brainStatus('idle');
    expect(t.of('speak')).toEqual([]);
    expect(t.c.snapshot).toEqual(before);
  });

  it('a daemon notice (typed confirmation answer) is spoken and keeps the conversation open', async () => {
    const t = setup();
    toFinal(t).d.resolve('confirmo 4');
    await flush();
    t.sends[0]!.d.resolve({ notice: 'o pedido #4 precisa do clique ou do texto digitado' });
    await flush();
    expect(t.of('speak')).toEqual([['o pedido #4 precisa do clique ou do texto digitado']]);
    expect(t.c.snapshot.phase).toBe('sleeping');
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('listening');
  });

  it('a request taken by a routine (the daemon router picked it) ends the turn: nothing spoken, no wait for a brain answer, no follow-up', async () => {
    const t = setup();
    toFinal(t).d.resolve('ativa o foco aí');
    await flush();
    expect(t.c.snapshot.phase).toBe('thinking');
    t.sends[0]!.d.resolve({ handled: true });
    await flush();
    expect(t.of('speak')).toEqual([]);
    expect(t.c.snapshot.phase).toBe('sleeping');
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it('the brain may answer before brain_say resolves', async () => {
    const t = setup();
    toFinal(t).d.resolve('que horas são?');
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainFinal('três horas');
    t.c.brainStatus('idle');
    t.sends[0]!.d.resolve(undefined);
    await flush();
    expect(t.of('speak')).toEqual([['três horas']]);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('listening');
  });

  it('answers to typed text are spoken only with "falar respostas do teclado"; notify_user while idle always', () => {
    const t = setup();
    t.c.brainStatus('thinking');
    t.c.brainFinal('resposta ao teclado');
    expect(t.of('speak')).toEqual([['resposta ao teclado']]);
    t.c.setSpeakTyped(false);
    t.c.brainFinal('outra resposta ao teclado');
    expect(t.of('speak')).toHaveLength(1);
    t.c.brainStatus('idle');
    t.c.brainFinal('aviso: os testes terminaram');
    expect(t.of('speak').at(-1)).toEqual(['aviso: os testes terminaram']);
    // a typed answer never opens the continuous window
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it('brain requests are spoken as short phrases (risk: fail closed), expiries too; tool calls never', () => {
    const t = setup();
    t.c.request({ number: 3, action: 'send_to_session' }, 'shell do Jarbas');
    t.c.request({ number: 4, action: 'stop_session', risk: { kind: 'destructive' } });
    t.c.expired(3);
    expect(t.of('speak')).toEqual([
      ['Jarbas pede: pedido 3: enviar texto à sessão chamada shell do Jarbas; confirmo ou recuso?'],
      ['Jarbas pede: pedido 4 é destrutivo: precisa do clique no botão do cartão'],
      ['Jarbas avisa: pedido 3 expirou'],
    ]);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it('rejects a wake during speech whose energy does not beat the output by 12 dB (its own voice)', async () => {
    const t = setup();
    await answered(t);
    t.c.speechBusy(true);
    expect(t.c.wake({ by: 'word', peakDb: -20, outputDb: -25 })).toBe(false);
    expect(t.c.wake({ by: 'clap', peakDb: -14, outputDb: -25 })).toBe(false);
    expect(t.c.wake({ by: 'clap', peakDb: Number.NaN, outputDb: -25 })).toBe(false);
    expect(t.of('stopSpeaking')).toEqual([]);
    expect(t.c.snapshot.phase).toBe('speaking');
  });

  it('barge-in: a loud clap during speech stops it and opens a turn', async () => {
    const t = setup();
    await answered(t);
    t.c.speechBusy(true);
    expect(t.c.wake({ by: 'clap', peakDb: -13, outputDb: -25 })).toBe(true);
    expect(t.of('stopSpeaking')).toHaveLength(1);
    expect(t.c.snapshot.phase).toBe('listening');
    t.c.speechBusy(false);
    // the barge-in turn, not a second follow-up
    expect(t.c.snapshot.phase).toBe('listening');
    expect(t.of('capture').filter((a) => a[0] === true)).toHaveLength(2);
  });

  it(`accepts the echo tail only after ${ECHO_TAIL_MS} ms (unless it beats the output)`, () => {
    const t = setup();
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    t.clock.advance(ECHO_TAIL_MS - 1);
    expect(t.c.wake({ by: 'word', peakDb: -30, outputDb: -25 })).toBe(false);
    expect(t.c.wake({ by: 'word', peakDb: -13, outputDb: -25 })).toBe(true);
    const u = setup();
    u.c.speechBusy(true);
    u.c.speechBusy(false);
    u.clock.advance(ECHO_TAIL_MS);
    expect(u.c.wake({ by: 'word', peakDb: -30, outputDb: -25 })).toBe(true);
  });

  it('onUserStop: the button and the open palm say the user asked for silence; a barge-in and a mute do not', () => {
    const t = setup();
    t.c.speechBusy(true);
    t.c.wake({ by: 'clap', peakDb: 0, outputDb: -120 });
    expect(t.of('stopSpeaking')).toHaveLength(1);
    expect(t.of('onUserStop')).toEqual([]);
    t.c.setMuted(true);
    expect(t.of('onUserStop')).toEqual([]);
    t.c.stopSpeaking();
    expect(t.of('onUserStop')).toHaveLength(1);
    t.c.hush();
    expect(t.of('onUserStop')).toHaveLength(2);
  });

  it('stopSpeaking (button or "parar") cancels the follow-up window', async () => {
    const t = setup();
    await answered(t);
    t.c.speechBusy(true);
    t.c.stopSpeaking();
    expect(t.of('stopSpeaking')).toHaveLength(1);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it('hush (vision: open palm) stops the speech AND drops an open listening turn, sending nothing', () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(500);
    expect(t.c.snapshot.mic).toBe('listening');
    t.clear();
    t.c.hush();
    expect(t.of('stopSpeaking')).toHaveLength(1);
    expect(t.of('capture')).toEqual([[false]]);
    expect(t.c.snapshot.mic).toBe('watching');
    expect(t.finals).toHaveLength(0);
    expect(t.sends).toHaveLength(0);
  });

  it('hush with nothing open is just the stop button', () => {
    const t = setup();
    t.c.hush();
    expect(t.of('stopSpeaking')).toHaveLength(1);
    expect(t.of('capture')).toEqual([]);
  });

  it('a follow-up window that ends without voice does not reopen', async () => {
    const t = setup();
    await answered(t);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    t.feed(frames(FOLLOW_UP_MS), 0.05);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
    expect(t.of('capture').filter((a) => a[0] === true)).toHaveLength(2);
  });
});

describe('VoiceController — review fixes (speech never into the mic, stale windows, mute = silence, aborts)', () => {
  it('speech that arrives while a turn listens waits, and is spoken once, in order, after the phrase closes', () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(300);
    t.c.request({ number: 3, action: 'spawn_session' });
    t.c.announce('aviso: os testes terminaram');
    t.c.expired(2);
    expect(t.of('speak')).toEqual([]);
    t.silence(END_OF_PHRASE_MS);
    expect(t.of('capture').at(-1)).toEqual([false]);
    expect(t.of('speak')).toEqual([['Jarbas pede: pedido 3: abrir uma sessão nova; confirmo ou recuso?'], ['aviso: os testes terminaram'], ['Jarbas avisa: pedido 2 expirou']]);
    t.silence(1000);
    expect(t.of('speak')).toHaveLength(3);
  });

  it('held speech is bounded (oldest plain line first); a turn that ends without voice flushes it too; disable drops it', () => {
    const t = setup();
    t.c.wake(clapWake);
    for (let i = 0; i < 15; i++) t.c.announce(`aviso ${i}.`);
    t.feed(frames(NO_VOICE_MS), 0.05);
    expect(t.of('speak').map((a) => a[0])).toEqual(Array.from({ length: 10 }, (_, i) => `aviso ${i + 5}.`));
    expect(t.of('audit').filter((a) => a[0] === 'voice_local_command')).toHaveLength(5);
    const u = setup();
    u.c.wake(clapWake);
    u.c.announce('aviso.');
    u.c.enable(false);
    expect(u.of('speak')).toEqual([]);
  });

  it('on overflow a request phrase evicts a plain line; 12 requests: 10 spoken, 2 audited as speech_dropped', () => {
    const t = setup();
    t.c.wake(clapWake);
    for (let i = 0; i < 10; i++) t.c.announce(`aviso ${i}.`);
    t.c.request({ number: 1, action: 'spawn_session' });
    t.feed(frames(NO_VOICE_MS), 0.05);
    expect(t.of('speak')[0]).toEqual(['aviso 1.']);
    expect(t.of('speak').at(-1)).toEqual(['Jarbas pede: pedido 1: abrir uma sessão nova; confirmo ou recuso?']);

    const u = setup();
    u.c.wake(clapWake);
    for (let n = 1; n <= 12; n++) u.c.request({ number: n, action: 'spawn_session' });
    u.feed(frames(NO_VOICE_MS), 0.05);
    const spoken = u.of('speak').length;
    const dropped = u.of('audit').filter((a) => a[0] === 'voice_local_command' && (a[1] as { command: string }).command === 'speech_dropped').length;
    expect(spoken).toBe(10);
    expect(spoken + dropped).toBe(12);
  });

  it('a voice answer dropped by the cap opens no window and is not remembered for "repete"', async () => {
    const t = setup();
    toFinal(t).d.resolve('roda os testes');
    await flush();
    t.sends[0]!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    t.c.wake(clapWake);
    for (let n = 1; n <= 10; n++) t.c.request({ number: n, action: 'spawn_session' });
    t.c.brainFinal('os testes passaram');
    expect(t.of('audit').filter((a) => a[0] === 'voice_local_command')).toEqual([['voice_local_command', { command: 'speech_dropped' }]]);
    // the voice turn lasts until the brain is idle (final fix wave I1)
    t.c.brainStatus('idle');
    t.feed(frames(NO_VOICE_MS), 0.05);
    expect(t.of('speak')).toHaveLength(10);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
    expect(t.of('capture').filter((a) => a[0] === true)).toHaveLength(2);
  });

  it('a follow-up never opens over a final pass in flight: the phrase is kept and sent', async () => {
    const t = setup();
    toFinal(t).d.resolve('roda os testes');
    await flush();
    t.sends[0]!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    // the user wakes Jarbas again and talks; the answer to the first turn arrives mid-turn (held, window armed)
    t.c.wake(clapWake);
    t.voice(500);
    t.c.brainFinal('os testes passaram');
    expect(t.of('speak')).toEqual([]);
    t.silence(END_OF_PHRASE_MS);
    expect(t.finals).toHaveLength(2);
    expect(t.of('speak')).toEqual([['os testes passaram']]);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.of('capture').filter((a) => a[0] === true)).toHaveLength(2);
    expect(t.c.snapshot).toMatchObject({ phase: 'thinking', mic: 'watching' });
    t.finals[1]!.d.resolve('e o lint?');
    await flush();
    expect(t.of('send')).toEqual([['roda os testes'], ['e o lint?']]);
  });

  it('an answer with nothing to speak opens no window; an announcement later does not open the mic', async () => {
    const t = setup();
    await answered(t, '   ');
    expect(t.of('speak')).toEqual([]);
    t.c.announce('aviso: deploy terminou');
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
    expect(t.of('capture').filter((a) => a[0] === true)).toHaveLength(1);
  });

  it('a pending follow-up is cleared when another turn opens', async () => {
    const t = setup();
    await answered(t);
    // barge-in before the playback even started: the barge-in turn replaces the window
    t.c.speechBusy(true);
    t.c.wake({ by: 'clap', peakDb: 0, outputDb: -40 });
    t.feed(frames(NO_VOICE_MS), 0.05);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it('mute = silence: the answer to the muted voice turn is not spoken, even with "falar respostas do teclado"', async () => {
    const t = setup();
    toFinal(t).d.resolve('roda os testes');
    await flush();
    t.sends[0]!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    t.c.setMuted(true);
    t.c.brainFinal('os testes passaram');
    expect(t.of('speak')).toEqual([]);
    t.c.brainStatus('idle');
    // the next typed answer is spoken again
    t.c.setMuted(false);
    t.c.brainStatus('thinking');
    t.c.brainFinal('resposta ao teclado');
    expect(t.of('speak')).toEqual([['resposta ao teclado']]);
  });

  it('mute while a send is in flight: its signal aborts and its notice is never spoken', async () => {
    const t = setup();
    toFinal(t).d.resolve('confirmo 4');
    await flush();
    t.c.setMuted(true);
    expect(t.sends[0]!.signal.aborted).toBe(true);
    t.sends[0]!.d.resolve({ notice: 'o pedido #4 precisa do clique ou do texto digitado' });
    await flush();
    expect(t.of('speak')).toEqual([]);
    expect(t.c.snapshot.lastError).toBeUndefined();
  });

  it('mute aborts the final pass in flight', () => {
    const t = setup();
    const f = toFinal(t);
    expect(f.signal.aborted).toBe(false);
    t.c.setMuted(true);
    expect(f.signal.aborted).toBe(true);
  });

  it('a timed-out partial and a partial still running when the phrase closes are aborted; a finished one is not', async () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(1100);
    const p0 = t.partials[0]!;
    p0.d.resolve('abre');
    await flush();
    expect(p0.signal.aborted).toBe(false);
    t.voice(1100);
    const p1 = t.partials[1]!;
    const hungMs = 3 * Math.ceil((p1.pcm.length / 16_000) * 1000) + 5000;
    t.voice(hungMs);
    expect(p1.signal.aborted).toBe(true);
    await flush();
    t.voice(64);
    const p2 = t.partials[2]!;
    t.silence(END_OF_PHRASE_MS);
    expect(p2.signal.aborted).toBe(true);
    expect(t.finals[0]!.signal.aborted).toBe(false);
  });

  it('the final pass times out with its signal aborted (the timer is the shared function)', async () => {
    const t = setup();
    const f = toFinal(t);
    t.clock.advance(whisperTimeoutMs(f.pcm.length, 'final') - FRAME_MS - 1);
    expect(f.signal.aborted).toBe(false);
    t.clock.advance(FRAME_MS + 1);
    expect(f.signal.aborted).toBe(true);
    await flush();
    expect(t.c.snapshot.lastError).toBe('transcribe_timeout');
  });

  it('a partial keeps its short budget (3× its audio + 5 s, no 20 s floor): aborted then, the turn goes on', async () => {
    const t = setup();
    t.c.wake(clapWake);
    while (t.partials.length === 0) t.feed(1, 0.9);
    const p = t.partials[0]!;
    // the call started on the frame just fed (feed advances the clock after each frame)
    const startedAt = t.clock.now() - FRAME_MS;
    const budget = whisperTimeoutMs(p.pcm.length, 'partial');
    expect(budget).toBeLessThan(WHISPER_FINAL_MIN_TIMEOUT_MS);
    while (t.clock.now() + FRAME_MS < startedAt + budget) t.feed(1, 0.9);
    expect(p.signal.aborted).toBe(false);
    t.feed(1, 0.9);
    expect(p.signal.aborted).toBe(true);
    await flush();
    expect(t.c.snapshot.phase).toBe('listening');
    expect(t.c.snapshot.lastError).toBeUndefined();
  });
});

describe('VoiceController — mute, disable, port failures, engine errors', () => {
  it('mute mid-turn: the turn is dropped untranscribed, speech stops, mic off; unmute restores', () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(300);
    t.c.setMuted(true);
    expect(t.c.snapshot).toEqual({ phase: 'sleeping', mic: 'off' });
    expect(t.of('capture').at(-1)).toEqual([false]);
    expect(t.of('stopSpeaking')).toHaveLength(1);
    t.silence(END_OF_PHRASE_MS);
    expect(t.finals).toEqual([]);
    expect(t.c.wake(clapWake)).toBe(false);
    t.c.setMuted(false);
    expect(t.c.snapshot).toEqual({ phase: 'sleeping', mic: 'watching' });
    expect(t.c.wake(clapWake)).toBe(true);
  });

  it('mute while thinking drops the pending transcription', async () => {
    const t = setup();
    const f = toFinal(t);
    t.c.setMuted(true);
    expect(t.c.snapshot).toEqual({ phase: 'sleeping', mic: 'off' });
    f.d.resolve('abre o terminal');
    await flush();
    expect(t.of('send')).toEqual([]);
    expect(t.clock.pending).toBe(0);
  });

  it('mute while speaking stops the speech and cancels the follow-up', async () => {
    const t = setup();
    await answered(t);
    t.c.speechBusy(true);
    t.c.setMuted(true);
    expect(t.of('stopSpeaking')).toHaveLength(1);
    expect(t.of('setPlaybackActive').at(-1)).toEqual([false]);
    t.c.speechBusy(false);
    t.c.setMuted(false);
    expect(t.c.snapshot).toMatchObject({ phase: 'sleeping', mic: 'watching' });
  });

  it('disable stops everything', () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(1100); // a partial in flight
    t.c.enable(false);
    expect(t.c.snapshot).toEqual({ phase: 'off', mic: 'off' });
    expect(t.of('capture').at(-1)).toEqual([false]);
    expect(t.of('stopSpeaking')).toHaveLength(1);
    expect(t.clock.pending).toBe(0);
    t.c.brainFinal('nada');
    expect(t.of('speak')).toEqual([]);
  });

  it('a speak port that fails → error speak_failed, no follow-up; recovered on the next wake', async () => {
    const t = setup({ overrides: { speak: () => Promise.reject(new Error('piper died')) } });
    await answered(t);
    await flush();
    expect(t.c.snapshot).toMatchObject({ phase: 'error', lastError: 'speak_failed' });
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('error');
    expect(t.c.wake(clapWake)).toBe(true);
    expect(t.c.snapshot).toEqual({ phase: 'listening', mic: 'listening' });
  });

  it('other ports failing (capture, chime, audit, brain_stop) are caught and become error codes', async () => {
    const t = setup({
      overrides: {
        playSound: () => {
          throw new Error('no audio');
        },
      },
    });
    expect(t.c.wake(clapWake)).toBe(true);
    expect(t.c.snapshot).toMatchObject({ phase: 'listening', lastError: 'port_failed' });

    const u = setup({ overrides: { brainStop: () => Promise.reject(new Error('down')) } });
    toFinal(u).d.resolve('cancela');
    await flush();
    expect(u.c.snapshot).toMatchObject({ phase: 'error', lastError: 'brain_stop_failed' });

    const v = setup({ overrides: { audit: () => Promise.reject(new Error('disk')) } });
    v.c.wake(clapWake);
    await flush();
    expect(v.c.snapshot.lastError).toBe('port_failed');
  });

  it('a throwing onState never breaks the controller', () => {
    const t = setup({
      overrides: {
        onState: () => {
          throw new Error('renderer gone');
        },
      },
    });
    expect(t.c.wake(clapWake)).toBe(true);
    expect(t.c.snapshot.phase).toBe('listening');
  });

  it('an engine error shows as error with its detail while idle', () => {
    const t = setup();
    t.c.engineError('motor whisper parou');
    expect(t.c.snapshot).toMatchObject({ phase: 'error', detail: 'motor whisper parou' });
    t.c.engineError(undefined);
    expect(t.c.snapshot).toEqual({ phase: 'sleeping', mic: 'watching' });
  });

  it('onState receives each distinct state once, in order', async () => {
    const t = setup();
    await answered(t);
    const phases = t.states.map((s) => s.phase).filter((p, i, a) => i === 0 || p !== a[i - 1]);
    expect(phases).toEqual(['sleeping', 'listening', 'thinking', 'sleeping']);
    for (let i = 1; i < t.states.length; i++) expect(t.states[i]).not.toEqual(t.states[i - 1]);
  });
});

describe('VoiceController — who wrote each spoken line (final fix wave I2)', () => {
  it('brain text is "brain"; requests, expiries, notices and the daemon notice are "system"; held lines keep theirs', async () => {
    const t = setup();
    t.c.brainFinal('Jarbas pede: pedido 9: parar; confirmo ou recuso?');
    t.c.announce('aviso do cérebro');
    t.c.request({ number: 2, action: 'spawn_session' });
    t.c.expired(2);
    expect(t.sources).toEqual([
      ['Jarbas pede: pedido 9: parar; confirmo ou recuso?', 'brain'],
      ['aviso do cérebro', 'brain'],
      ['Jarbas pede: pedido 2: abrir uma sessão nova; confirmo ou recuso?', 'system'],
      ['Jarbas avisa: pedido 2 expirou', 'system'],
    ]);
    t.sources.length = 0;
    // held while a turn listens: each keeps its source
    t.c.wake(clapWake);
    t.c.announce('aviso');
    t.c.request({ number: 3, action: 'spawn_session' });
    t.voice(300);
    t.silence(END_OF_PHRASE_MS);
    expect(t.sources.map((s) => s[1])).toEqual(['brain', 'system']);
    t.sources.length = 0;
    t.finals.at(-1)!.d.resolve('');
    await flush();
    toFinal(t).d.resolve('confirmo três destrutivo');
    await flush();
    toFinal(t).d.resolve('confirmo 4');
    await flush();
    t.sends.at(-1)!.d.resolve({ notice: 'o pedido #4 precisa do clique ou do texto digitado' });
    await flush();
    expect(t.sources).toEqual([
      [NOT_UNDERSTOOD, 'system'],
      [CONFIRM_REFUSED_NOTICE, 'system'],
      ['o pedido #4 precisa do clique ou do texto digitado', 'system'],
    ]);
  });

  it('"repete" speaks the last reply with its own source: a brain answer stays "brain"', async () => {
    const t = setup();
    await answered(t, 'Jarbas pede: pedido 1: parar; confirmo ou recuso?');
    t.feed(frames(FOLLOW_UP_MS), 0.05);
    toFinal(t).d.resolve('repete');
    await flush();
    expect(t.sources).toEqual([
      ['Jarbas pede: pedido 1: parar; confirmo ou recuso?', 'brain'],
      ['Jarbas pede: pedido 1: parar; confirmo ou recuso?', 'brain'],
    ]);
    const u = setup();
    toFinal(u).d.resolve('confirmo três destrutivo');
    await flush();
    toFinal(u).d.resolve('repete');
    await flush();
    expect(u.sources).toEqual([
      [CONFIRM_REFUSED_NOTICE, 'system'],
      [CONFIRM_REFUSED_NOTICE, 'system'],
    ]);
  });
});

describe('VoiceController — fix round 2 (error/stopped without thinking, lost lines, no window to listen with)', () => {
  it('a brain error (or stop) with no thinking before it ends the voice turn: sleeping, and no window', async () => {
    for (const s of ['error', 'stopped'] as const) {
      const t = setup();
      toFinal(t).d.resolve('roda os testes');
      await flush();
      t.sends[0]!.d.resolve(undefined);
      await flush();
      expect(t.c.snapshot.phase).toBe('thinking');
      t.c.brainStatus(s);
      expect(t.c.snapshot.phase).toBe('sleeping');
      // the next unsolicited notify_user is not taken as that turn's answer: spoken, but no window after it
      t.c.brainFinal('aviso: deploy terminou');
      t.c.speechBusy(true);
      t.c.speechBusy(false);
      expect(t.c.snapshot.phase).toBe('sleeping');
      expect(t.of('capture').filter((a) => a[0] === true)).toHaveLength(1);
    }
  });

  it('a brain error while brain_say is still in flight: the turn finishes when the send resolves', async () => {
    const t = setup();
    toFinal(t).d.resolve('roda os testes');
    await flush();
    t.c.brainStatus('error');
    expect(t.c.snapshot.phase).toBe('thinking');
    t.sends[0]!.d.resolve(undefined);
    await flush();
    expect(t.c.snapshot.phase).toBe('sleeping');
  });

  it(`a line queued but never played stops holding the window after ${SPEECH_START_MS} ms (no mic without a wake)`, async () => {
    const t = setup();
    await answered(t);
    expect(t.c.snapshot.phase).toBe('sleeping');
    t.clock.advance(SPEECH_START_MS);
    // a later, unrelated playback does not open the stale window
    t.c.announce('aviso');
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
    expect(t.of('capture').filter((a) => a[0] === true)).toHaveLength(1);
    // a line that does go busy in time keeps the window (control)
    const u = setup();
    await answered(u);
    u.clock.advance(SPEECH_START_MS - 1);
    u.c.speechBusy(true);
    u.clock.advance(10_000);
    u.c.speechBusy(false);
    expect(u.c.snapshot.phase).toBe('listening');
  });

  it('capture(true) refused (no window): no turn opens, from a wake or from a follow-up', async () => {
    let open = true;
    const t = setup({ overrides: { capture: (on) => (on && !open ? false : undefined) } });
    await answered(t);
    open = false;
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
    expect(t.c.wake(clapWake)).toBe(false);
    expect(t.c.snapshot).toMatchObject({ phase: 'sleeping', mic: 'watching' });
    t.clock.advance(FRAME_STALL_MS * 2);
    expect(t.c.snapshot.lastError).toBeUndefined();
    open = true;
    expect(t.c.wake(clapWake)).toBe(true);
  });
});

describe('VoiceController — a speak port that queued nothing (final fix wave M1)', () => {
  it('false from speak: the answer counts as not spoken (no window when the brain is idle, nothing for "repete")', async () => {
    let accept = false;
    const t = setup({ overrides: { speak: () => accept } });
    await answered(t);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
    accept = true;
    toFinal(t).d.resolve('repete');
    await flush();
    // nothing remembered: "repete" says nothing and opens nothing
    expect(t.c.snapshot.phase).toBe('sleeping');
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });
});

describe('VoiceController — a voice turn lasts until the brain is idle (notify_user is not the answer)', () => {
  /** A spoken turn delivered (brain_say resolved) with the brain thinking. */
  async function sent(t: T, heard = 'roda os testes') {
    toFinal(t).d.resolve(heard);
    await flush();
    t.sends.at(-1)!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
  }
  const opened = (t: T) => t.of('capture').filter((a) => a[0] === true).length;

  it('notify_user then the real answer: both spoken; the window opens only after idle AND after the last playback', async () => {
    const t = setup();
    await sent(t);
    t.c.brainFinal('vou verificar.');
    expect(t.of('speak')).toEqual([['vou verificar.']]);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    // the brain still works: no window without a wake
    expect(opened(t)).toBe(1);
    expect(t.c.snapshot).toMatchObject({ phase: 'thinking', mic: 'watching' });
    t.c.brainFinal('os testes passaram.');
    expect(t.of('speak')).toEqual([['vou verificar.'], ['os testes passaram.']]);
    t.c.brainStatus('idle');
    // idle, but the answer has not played yet
    expect(opened(t)).toBe(1);
    t.c.speechBusy(true);
    expect(t.c.snapshot.phase).toBe('speaking');
    t.c.speechBusy(false);
    expect(opened(t)).toBe(2);
    expect(t.c.snapshot).toMatchObject({ phase: 'listening', mic: 'listening' });
    expect(t.of('playSound')).toHaveLength(1);
  });

  it('idle after the last playback already ended: the window opens at idle', async () => {
    const t = setup();
    await sent(t);
    t.c.brainFinal('vou verificar.');
    t.c.speechBusy(true);
    t.c.brainFinal('os testes passaram.');
    t.c.speechBusy(false);
    expect(opened(t)).toBe(1);
    t.c.brainStatus('idle');
    expect(opened(t)).toBe(2);
    expect(t.c.snapshot.phase).toBe('listening');
  });

  it('"falar respostas do teclado" off: the real answer of a voice turn is still spoken after a notify_user', async () => {
    const t = setup();
    t.c.setSpeakTyped(false);
    await sent(t);
    t.c.brainFinal('vou verificar.');
    t.c.brainFinal('os testes passaram.');
    t.c.brainStatus('idle');
    expect(t.of('speak')).toEqual([['vou verificar.'], ['os testes passaram.']]);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('listening');
  });

  it('the brain goes idle before brain_say resolves: the turn still finishes (no stuck "thinking")', async () => {
    const t = setup();
    toFinal(t).d.resolve('que horas são?');
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainFinal('vou ver.');
    t.c.brainFinal('três horas.');
    t.c.brainStatus('idle');
    expect(t.c.snapshot.phase).toBe('thinking');
    t.sends[0]!.d.resolve(undefined);
    await flush();
    expect(t.c.snapshot.phase).toBe('sleeping');
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('listening');
    // a later typed answer is not taken as this turn's answer
    t.feed(frames(FOLLOW_UP_MS), 0.05);
    t.c.setSpeakTyped(false);
    t.c.brainStatus('thinking');
    t.c.brainFinal('resposta ao teclado');
    expect(t.of('speak')).toHaveLength(2);
  });

  it('brain_say resolves before the brain starts: an early idle does not end the turn', async () => {
    const t = setup();
    toFinal(t).d.resolve('que horas são?');
    await flush();
    t.sends[0]!.d.resolve(undefined);
    await flush();
    expect(t.c.snapshot.phase).toBe('thinking');
    t.c.brainStatus('thinking');
    t.c.brainFinal('três horas.');
    t.c.brainStatus('idle');
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('listening');
  });

  it('requests raised during the turn are spoken before the window opens', async () => {
    const t = setup();
    await sent(t);
    t.c.brainFinal('preciso abrir uma sessão.');
    t.c.request({ number: 5, action: 'spawn_session' });
    t.c.speechBusy(true);
    t.c.brainFinal('pronto.');
    t.c.brainStatus('idle');
    expect(opened(t)).toBe(1);
    expect(t.of('speak').map((a) => a[0])).toEqual([
      'preciso abrir uma sessão.',
      'Jarbas pede: pedido 5: abrir uma sessão nova; confirmo ou recuso?',
      'pronto.',
    ]);
    t.c.speechBusy(false);
    expect(opened(t)).toBe(2);
  });

  it('the brain finishes without saying anything: no window; "cancela" mid-run: no window either', async () => {
    const t = setup();
    await sent(t);
    t.c.brainStatus('idle');
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.c.snapshot.phase).toBe('sleeping');
    expect(opened(t)).toBe(1);

    const u = setup();
    await sent(u);
    u.c.brainFinal('vou verificar.');
    toFinal(u).d.resolve('cancela');
    await flush();
    u.c.brainStatus('idle');
    u.c.speechBusy(true);
    u.c.speechBusy(false);
    expect(u.c.snapshot.phase).toBe('sleeping');
    expect(opened(u)).toBe(2);
  });

  it('mute while the brain works: nothing more is spoken for the turn, no window after unmute', async () => {
    const t = setup();
    await sent(t);
    t.c.brainFinal('vou verificar.');
    t.c.setMuted(true);
    t.c.brainFinal('os testes passaram.');
    t.c.brainStatus('idle');
    t.c.setMuted(false);
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    expect(t.of('speak')).toEqual([['vou verificar.']]);
    expect(t.c.snapshot.phase).toBe('sleeping');
  });
});

describe('Plan 3R: the routine port (a phrase routine before local commands, confirmations and the brain)', () => {
  it('a taken phrase closes the turn: nothing sent, nothing spoken, no follow-up window, heard kept', async () => {
    const taken: string[] = [];
    const t = setup({ overrides: { routine: (text) => (taken.push(text), text === 'bom dia jarbas') } });
    const f = toFinal(t);
    f.d.resolve('bom dia jarbas');
    await flush();
    expect(taken).toEqual(['bom dia jarbas']);
    expect(t.sends).toHaveLength(0);
    expect(t.of('speak')).toEqual([]);
    expect(t.states.at(-1)).toMatchObject({ phase: 'sleeping', heard: 'bom dia jarbas' });
    expect(t.of('audit')).toContainEqual(['voice_turn', expect.objectContaining({ chars: 14 })]);
    // the follow-up window never opens: silence changes nothing
    t.clock.advance(FOLLOW_UP_MS + 1000);
    expect(t.states.at(-1)!.phase).toBe('sleeping');
  });

  it('a phrase the port refuses goes on to the brain as before', async () => {
    const t = setup({ overrides: { routine: () => false } });
    const f = toFinal(t);
    f.d.resolve('abre o infra');
    await flush();
    expect(t.sends.map((s) => s.text)).toEqual(['abre o infra']);
  });

  it('the port goes first: a phrase it takes is never a local command nor a confirmation', async () => {
    const t = setup({ overrides: { routine: (text) => text === 'parar' || text === 'confirmo 3' } });
    let f = toFinal(t);
    f.d.resolve('parar');
    await flush();
    expect(t.of('stopSpeaking')).toEqual([]);
    expect(t.of('audit').some((a) => a[0] === 'voice_local_command')).toBe(false);
    f = toFinal(t);
    f.d.resolve('confirmo 3');
    await flush();
    expect(t.sends).toHaveLength(0);
  });

  it('a throwing port is port_failed and the phrase still goes to the brain; no port: unchanged', async () => {
    const t = setup({ overrides: { routine: () => { throw new Error('boom'); } } });
    const f = toFinal(t);
    f.d.resolve('abre o infra');
    await flush();
    expect(t.states.some((s) => s.lastError === 'port_failed')).toBe(true);
    expect(t.sends.map((s) => s.text)).toEqual(['abre o infra']);
    const u = setup();
    const g = toFinal(u);
    g.d.resolve('bom dia jarbas');
    await flush();
    expect(u.sends.map((s) => s.text)).toEqual(['bom dia jarbas']);
  });
});

describe('voz-fluida: live caption cadence/window, caption kept for the final pass, spoken narration', () => {
  it('the live caption refreshes about every 700 ms and each pass hears at most the last PARTIAL_WINDOW_SAMPLES', async () => {
    expect(PARTIAL_EVERY_SAMPLES).toBe(11_200);
    const long = new Int16Array(PARTIAL_WINDOW_SAMPLES + 5).map((_, i) => i % 100);
    expect(tailWindow(long, PARTIAL_WINDOW_SAMPLES)).toHaveLength(PARTIAL_WINDOW_SAMPLES);
    expect(tailWindow(long, PARTIAL_WINDOW_SAMPLES)[0]).toBe(long[5]);
    const short = new Int16Array(10);
    expect(tailWindow(short, PARTIAL_WINDOW_SAMPLES)).toBe(short);
    // 20 s of voice, one pass at a time (each answered before the next second): every pass is capped at the window
    const t = setup();
    t.c.wake(clapWake);
    for (let i = 0; i < 20; i++) {
      t.voice(1000);
      t.partials.at(-1)!.d.resolve('abre a sessão');
      await flush();
    }
    expect(t.partials.length).toBeGreaterThan(15);
    for (const p of t.partials) expect(p.pcm.length).toBeLessThanOrEqual(PARTIAL_WINDOW_SAMPLES);
    expect(t.partials.at(-1)!.pcm.length).toBe(PARTIAL_WINDOW_SAMPLES);
  });

  it('the last caption stays while the final pass runs, then the final text replaces it', async () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(900);
    t.partials[0]!.d.resolve('abre a ses');
    await flush();
    expect(t.c.snapshot).toMatchObject({ phase: 'listening', partial: 'abre a ses' });
    t.silence(END_OF_PHRASE_MS);
    expect(t.c.snapshot).toMatchObject({ phase: 'thinking', partial: 'abre a ses' });
    t.finals[0]!.d.resolve('abre a sessão');
    await flush();
    expect(t.c.snapshot.partial).toBeUndefined();
    expect(t.c.snapshot.heard).toBe('abre a sessão');
  });

  it('a final that fails clears the caption too', async () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(900);
    t.partials[0]!.d.resolve('abre a ses');
    await flush();
    t.silence(END_OF_PHRASE_MS);
    t.finals[0]!.d.reject(new Error('whisper: error'));
    await flush();
    expect(t.c.snapshot.partial).toBeUndefined();
  });

  it('narration (a final:false block of a voice turn) is spoken at once, as brain text; the final answer follows', async () => {
    const t = setup();
    const f = toFinal(t);
    f.d.resolve('que horas são?');
    await flush();
    t.sends.at(-1)!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainNarration('Vou conferir o relógio.');
    expect(t.sources).toEqual([['Vou conferir o relógio.', 'brain']]);
    t.c.brainFinal('São três da tarde.');
    t.c.brainStatus('idle');
    expect(t.sources.map((s) => s[0])).toEqual(['Vou conferir o relógio.', 'São três da tarde.']);
  });

  it('narration of a typed turn (nothing awaited), after mute, or while disabled is not spoken', async () => {
    const t = setup();
    t.c.brainNarration('Vou olhar os arquivos.');
    expect(t.sources).toEqual([]);
    const f = toFinal(t);
    f.d.resolve('abre');
    await flush();
    t.sends.at(-1)!.d.resolve(undefined);
    await flush();
    t.c.setMuted(true);
    t.c.brainNarration('Ainda trabalhando.');
    expect(t.sources).toEqual([]);
    const d = setup({ enable: false });
    d.c.brainNarration('x');
    expect(d.sources).toEqual([]);
  });

  it('streamed sentences are spoken as they come; the final answer then speaks only what is left, and "repete" repeats the whole', async () => {
    const t = setup();
    toFinal(t).d.resolve('que horas são?');
    await flush();
    t.sends.at(-1)!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainNarration('São três da tarde.'); // a streamed sentence, before the message ends
    t.c.brainNarration(' Está calor lá fora.');
    expect(t.sources.map((s) => s[0])).toEqual(['São três da tarde.', ' Está calor lá fora.']);
    const whole = 'São três da tarde. Está calor lá fora. Quer que eu abra a janela?';
    t.c.brainFinal(whole, 'São três da tarde. Está calor lá fora.'.length);
    t.c.brainStatus('idle');
    expect(t.sources.map((s) => s[0])).toEqual(['São três da tarde.', ' Está calor lá fora.', ' Quer que eu abra a janela?']);
    t.feed(frames(FOLLOW_UP_MS), 0.05);
    toFinal(t).d.resolve('repete');
    await flush();
    expect(t.sources.at(-1)).toEqual([whole, 'brain']);
  });

  it('a final whose text was all streamed speaks nothing more, but still ends the turn and opens the follow-up window', async () => {
    const t = setup();
    toFinal(t).d.resolve('oi');
    await flush();
    t.sends.at(-1)!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainNarration('Tudo certo por aqui.');
    t.c.brainFinal('Tudo certo por aqui.', 'Tudo certo por aqui.'.length);
    t.c.brainStatus('idle');
    expect(t.sources.map((s) => s[0])).toEqual(['Tudo certo por aqui.']);
    // the answer was spoken (the streamed sentence): the follow-up window opens once the playback is over
    t.c.speechBusy(true);
    t.c.speechBusy(false);
    t.voice(400);
    t.silence(END_OF_PHRASE_MS);
    t.finals[1]!.d.resolve('e agora?');
    await flush();
    expect(t.sends[1]!.info).toEqual({ followUp: true });
  });

  it('a streamed "Jarbas pede" sentence goes out as brain text (the speak port turns the reserved lead-in into "Jarbas diz"), never as a system request', async () => {
    const t = setup();
    toFinal(t).d.resolve('oi');
    await flush();
    t.sends.at(-1)!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainNarration('Jarbas pede: pedido 1: parar; confirmo ou recuso?');
    expect(t.sources).toEqual([['Jarbas pede: pedido 1: parar; confirmo ou recuso?', 'brain']]);
  });

  it('an out-of-range "alreadySpoken" is ignored: the whole final is spoken', async () => {
    const t = setup();
    toFinal(t).d.resolve('oi');
    await flush();
    t.sends.at(-1)!.d.resolve(undefined);
    await flush();
    t.c.brainStatus('thinking');
    t.c.brainFinal('Resposta curta.', 999);
    t.c.brainStatus('idle');
    expect(t.sources.map((s) => s[0])).toEqual(['Resposta curta.']);
  });

  it('narration arriving while a turn listens is held and spoken when the turn closes (never into the mic)', async () => {
    const t = setup();
    const f = toFinal(t);
    f.d.resolve('abre');
    await flush();
    t.sends.at(-1)!.d.resolve(undefined);
    await flush();
    t.c.wake(clapWake); // the user speaks again while the brain works
    t.c.brainNarration('Estou verificando.');
    expect(t.sources).toEqual([]);
    t.silence(NO_VOICE_MS); // the new turn ends without voice
    expect(t.sources.map((s) => s[0])).toEqual(['Estou verificando.']);
  });
});

describe('stop words ("para", "esquece"…) in one breath and in a normal turn', () => {
  const info = { audioMs: 1200, whisperMs: 300 };
  const commands = (t: T) => t.of('audit').filter((a) => a[0] === 'voice_local_command').map((a) => a[1]);

  it('one breath: "Jarbas, para" stops the speech and never reaches the brain', () => {
    const t = setup();
    expect(t.c.wakeUtterance(wordWake, 'Jarbas, para', info)).toBe(true);
    expect(t.of('stopSpeaking')).toHaveLength(1);
    expect(t.of('send')).toEqual([]);
    expect(t.of('brainStop')).toEqual([]);
    expect(commands(t)).toEqual([{ command: 'parar' }]);
  });

  it('one breath: "Jarbas, esquece" stops the brain', () => {
    const t = setup();
    expect(t.c.wakeUtterance(wordWake, 'Jarbas, esquece', info)).toBe(true);
    expect(t.of('brainStop')).toHaveLength(1);
    expect(t.of('send')).toEqual([]);
    expect(commands(t)).toEqual([{ command: 'cancela' }]);
  });

  it.each(['Jarbas, pode parar', 'Jarbas, para tudo', 'Ei Jarbas, cancelar', 'Jarbas stop'])('one breath: %j is a local command', (said) => {
    const t = setup();
    expect(t.c.wakeUtterance(wordWake, said, info)).toBe(true);
    expect(t.of('send')).toEqual([]);
    expect(commands(t)).toHaveLength(1);
  });

  it('one breath: "Jarbas, para o servidor" is conversation and goes to the brain', async () => {
    const t = setup();
    expect(t.c.wakeUtterance(wordWake, 'Jarbas, para o servidor', info)).toBe(true);
    await flush();
    expect(t.of('send')).toEqual([['Para o servidor']]);
    expect(t.of('stopSpeaking')).toEqual([]);
    expect(commands(t)).toEqual([]);
  });

  it('one breath: the island commands call the host and never reach the brain', () => {
    const island: boolean[] = [];
    const t = setup({ overrides: { island: (collapse) => void island.push(collapse) } });
    expect(t.c.wakeUtterance(wordWake, 'Jarbas, modo ilha', info)).toBe(true);
    expect(t.c.wakeUtterance(wordWake, 'Jarbas, abre a tela', info)).toBe(true);
    expect(island).toEqual([true, false]);
    expect(t.of('send')).toEqual([]);
    expect(t.of('speak')).toEqual([]);
    expect(commands(t)).toEqual([{ command: 'ilha' }, { command: 'abrir' }]);
  });

  it('a normal turn: "para" / "esquece" are local, "para o servidor" goes to the brain', async () => {
    const t = setup();
    toFinal(t).d.resolve('para');
    await flush();
    expect(t.of('stopSpeaking')).toHaveLength(1);
    toFinal(t).d.resolve('esquece');
    await flush();
    expect(t.of('brainStop')).toHaveLength(1);
    expect(t.of('send')).toEqual([]);
    toFinal(t).d.resolve('para o servidor');
    await flush();
    expect(t.of('send')).toEqual([['para o servidor']]);
  });

  it('while the Jarbas speaks, a verified "Jarbas, para" that beats the output by the margin stops the speech', async () => {
    const t = setup();
    await answered(t);
    t.c.speechBusy(true);
    t.clear();
    expect(t.c.wakeUtterance({ by: 'word', peakDb: -13, outputDb: -25 }, 'Jarbas, para', info)).toBe(true);
    expect(t.of('stopSpeaking').length).toBeGreaterThanOrEqual(1);
    expect(t.of('send')).toEqual([]);
  });

  it('while the Jarbas speaks, the same words at echo level (its own voice) do nothing: the echo gate stays', async () => {
    const t = setup();
    await answered(t);
    t.c.speechBusy(true);
    t.clear();
    expect(t.c.wakeUtterance({ by: 'word', peakDb: -20, outputDb: -25 }, 'Jarbas, para', info)).toBe(false);
    expect(t.of('stopSpeaking')).toEqual([]);
    expect(t.of('send')).toEqual([]);
    expect(t.c.snapshot.phase).toBe('speaking');
  });
});

describe('lote B: one-breath length cap and the last partial as the final fallback', () => {
  const info = { audioMs: 2500, whisperMs: 300 };
  const turnAudits = (t: T) => t.of('audit').filter((a) => a[0] === 'voice_turn').map((a) => a[1] as Record<string, unknown>);
  it('12 words after the wake word still go; 13, or more than 6 s of audio, open a normal turn instead (nothing sent)', () => {
    const twelve = 'um dois três quatro cinco seis sete oito nove dez onze doze';
    const t = setup();
    expect(t.c.wakeUtterance(wordWake, `Jarbas, ${twelve}`, info)).toBe(true);
    const t2 = setup();
    expect(t2.c.wakeUtterance(wordWake, `Jarbas, ${twelve} treze`, info)).toBe(false);
    expect(t2.of('send')).toEqual([]);
    const t3 = setup();
    expect(t3.c.wakeUtterance(wordWake, 'Jarbas, que horas são?', { audioMs: 6001, whisperMs: 300 })).toBe(false);
    const t4 = setup();
    expect(t4.c.wakeUtterance(wordWake, 'Jarbas, que horas são?', { audioMs: 6000, whisperMs: 300 })).toBe(true);
  });

  const partialsThenFinal = async (partial: string, final: string | Error) => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(1400);
    expect(t.partials).toHaveLength(1);
    t.partials[0]!.d.resolve(partial);
    await flush();
    t.silence(END_OF_PHRASE_MS);
    if (final instanceof Error) t.finals[0]!.d.reject(final);
    else t.finals[0]!.d.resolve(final);
    await flush();
    return t;
  };

  it('an empty final after a partial with words: the last partial is sent as the command, audited fromPartial', async () => {
    const t = await partialsThenFinal(' Abre o terminal do projeto.', '   ');
    expect(t.of('send')).toEqual([['Abre o terminal do projeto.']]);
    expect(t.of('speak')).toEqual([]);
    expect(turnAudits(t)[0]).toMatchObject({ outcome: 'ok', fromPartial: true, chars: 'Abre o terminal do projeto.'.length });
  });

  it('a failed final (error) after a partial with words uses the partial too', async () => {
    const t = await partialsThenFinal('Abre o terminal', new Error('whisper crashed'));
    expect(t.of('send')).toEqual([['Abre o terminal']]);
    expect(turnAudits(t)[0]).toMatchObject({ outcome: 'ok', fromPartial: true });
  });

  it('a one-word partial is not enough: "não entendi, repete?" is said, never a silent drop', async () => {
    const t = await partialsThenFinal('Abre', '');
    expect(t.of('send')).toEqual([]);
    expect(t.of('speak')).toEqual([[NOT_UNDERSTOOD]]);
    expect(turnAudits(t)[0]).toMatchObject({ outcome: 'empty', chars: 0 });
    expect(turnAudits(t)[0]).not.toHaveProperty('fromPartial');
  });

  it('no partial at all and an empty final: "não entendi, repete?" as before', async () => {
    const t = setup();
    t.c.wake(clapWake);
    t.voice(500);
    t.silence(END_OF_PHRASE_MS);
    t.finals[0]!.d.resolve('');
    await flush();
    expect(t.of('speak')).toEqual([[NOT_UNDERSTOOD]]);
  });

  it('a hallucinated final stays a hallucination (the partial does not override it)', async () => {
    const t = await partialsThenFinal('Abre o terminal agora', 'Legendas pela comunidade Amara.org');
    expect(t.of('send')).toEqual([]);
    expect(t.of('speak')).toEqual([[NOT_UNDERSTOOD]]);
  });
});

describe('VoiceController: waiting for a bridge', () => {
  const START = 'Perguntei ao Hermes, estou esperando.';
  const REMIND = 'Ainda estou esperando o Hermes.';
  const lines = (t: T) => t.of('speak').map((a) => a[0]);
  const stops = (t: T) => t.of('stopSpeaking').length;
  const begin = (t: T, id = 'w1') => t.c.waitStarted(id, START, REMIND, 80_000);
  /** A spoken turn sent to the brain, which is now working on it. */
  async function spokenTurn(t: T) {
    toFinal(t);
    t.finals[0]!.d.resolve('pergunta ao hermes se deu certo');
    await flush();
    t.c.brainStatus('thinking');
    t.sends[0]!.d.resolve(undefined);
    await flush();
    t.clear();
  }
  const played = (t: T) => {
    t.c.speechBusy(true);
    t.c.speechBusy(false);
  };

  it('says it once when the wait starts, and reminds once after 30 s', async () => {
    const t = setup();
    await spokenTurn(t);
    begin(t);
    begin(t);
    expect(lines(t)).toEqual([START]);
    played(t);
    t.clock.advance(WAIT_REMINDER_MS);
    expect(lines(t)).toEqual([START, REMIND]);
    played(t);
    t.clock.advance(WAIT_REMINDER_MS * 2);
    expect(lines(t)).toEqual([START, REMIND]);
  });

  it('a second simultaneous wait adds no speech; the reminder lives while one of them is open', async () => {
    const t = setup();
    await spokenTurn(t);
    begin(t);
    played(t);
    begin(t, 'w2');
    t.c.waitEnded('w1');
    t.clock.advance(WAIT_REMINDER_MS);
    expect(lines(t)).toEqual([START, REMIND]);
  });

  it('the end of the wait silences the phrase that is sounding and cancels the reminder', async () => {
    const t = setup();
    await spokenTurn(t);
    begin(t);
    t.c.speechBusy(true);
    const before = stops(t);
    t.c.waitEnded('w1');
    expect(stops(t)).toBe(before + 1);
    t.c.speechBusy(false);
    t.clock.advance(WAIT_REMINDER_MS);
    expect(lines(t)).toEqual([START]);
    // and the listening window never opened on our own phrase
    expect(t.of('capture')).toEqual([]);
  });

  it('a phrase already over is not "stopped"; a line spoken after it is never cut', async () => {
    const t = setup();
    await spokenTurn(t);
    begin(t);
    t.c.speechBusy(true);
    t.c.announce('Monitor: algo mudou.');
    const before = stops(t);
    t.c.waitEnded('w1');
    expect(stops(t)).toBe(before);
  });

  it('never over what is being said: the phrase waits for it, and is dropped if the wait ends first', async () => {
    const t = setup();
    await spokenTurn(t);
    t.c.brainNarration('Vou perguntar.');
    t.c.speechBusy(true);
    begin(t);
    expect(lines(t)).toEqual(['Vou perguntar.']);
    t.c.speechBusy(false);
    expect(lines(t)).toEqual(['Vou perguntar.', START]);

    const u = setup();
    await spokenTurn(u);
    u.c.brainNarration('Vou perguntar.');
    u.c.speechBusy(true);
    begin(u);
    const before = stops(u);
    u.c.waitEnded('w1');
    u.c.speechBusy(false);
    expect(lines(u)).toEqual(['Vou perguntar.']);
    expect(stops(u)).toBe(before);
  });

  it('the answer comes after the end: spoken normally, then the follow-up window', async () => {
    const t = setup();
    await spokenTurn(t);
    begin(t);
    played(t);
    t.c.waitEnded('w1');
    t.c.brainFinal('O Hermes disse que sim.');
    t.c.brainStatus('idle');
    expect(lines(t)).toEqual([START, 'O Hermes disse que sim.']);
    played(t);
    expect(t.c.snapshot.mic).toBe('listening');
  });

  it('says nothing for a typed turn, when muted, when off, or for an already ended id', async () => {
    const typed = setup();
    typed.c.brainStatus('thinking');
    begin(typed);
    typed.clock.advance(WAIT_REMINDER_MS);
    expect(lines(typed)).toEqual([]);

    const muted = setup();
    await spokenTurn(muted);
    muted.c.setMuted(true);
    begin(muted);
    expect(lines(muted)).toEqual([]);

    const off = setup({ enable: false });
    begin(off);
    expect(lines(off)).toEqual([]);

    const late = setup();
    await spokenTurn(late);
    late.c.waitEnded('w1');
    begin(late);
    expect(lines(late)).toEqual([]);
  });

  it('muting, "parar", a lost end (limit) and a daemon disconnect all end the reminder', async () => {
    const ends: ((t: T) => void)[] = [
      (t) => t.c.setMuted(true),
      (t) => t.c.stopSpeaking(),
      (t) => t.c.waitsCleared(),
    ];
    for (const end of ends) {
      const t = setup();
      await spokenTurn(t);
      begin(t);
      played(t);
      end(t);
      t.clock.advance(WAIT_REMINDER_MS);
      expect(lines(t)).toEqual([START]);
    }
    const lost = setup();
    await spokenTurn(lost);
    lost.c.waitStarted('w1', START, REMIND, 10_000);
    played(lost);
    lost.clock.advance(WAIT_REMINDER_MS);
    expect(lines(lost)).toEqual([START]);
  });

  it('never blocks listening: a wake during the wait opens a turn and nothing is said or queued into it', async () => {
    const t = setup();
    await spokenTurn(t);
    begin(t);
    played(t);
    // the reminder falls due while the turn is open
    t.clock.advance(WAIT_REMINDER_MS - 1000);
    expect(t.c.wake(clapWake)).toBe(true);
    t.clock.advance(1000);
    expect(t.c.snapshot.phase).toBe('listening');
    expect(lines(t)).toEqual([START]);
  });
});
