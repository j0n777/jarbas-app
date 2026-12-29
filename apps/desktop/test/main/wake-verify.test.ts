import { describe, expect, it } from 'vitest';
import { WAKE_VERIFY_TIMEOUT_MS, type VerifyWake, runWakeVerify, wakeVerifyModel, whisperWakeVerifier } from '../../src/main/voice/wake-verify';
import type { WhisperOutcome } from '../../src/main/voice/whisper';

const pcm = new Int16Array(25_600);
const stdout = (t: string): WhisperOutcome => ({ ok: true, text: `${t}\n`, cpu: false });

describe('wakeVerifyModel', () => {
  it('base, else tiny, else the configured model', () => {
    expect(wakeVerifyModel(() => true, 'small')).toBe('base');
    expect(wakeVerifyModel((m) => m !== 'base', 'small')).toBe('tiny');
    expect(wakeVerifyModel((m) => m === 'small', 'small')).toBe('small');
    expect(wakeVerifyModel(() => false, 'medium')).toBe('medium');
  });
});

describe('whisperWakeVerifier (the existing whisper path behind VerifyWake)', () => {
  const make = (out: WhisperOutcome | (() => Promise<WhisperOutcome>), has: (m: string) => boolean = () => true) => {
    const calls: { model: string }[] = [];
    let t = 1000;
    const v = whisperWakeVerifier({
      transcribe: async (_p, model) => {
        calls.push({ model });
        t += 250;
        return typeof out === 'function' ? out() : out;
      },
      has: has as never,
      configured: () => 'small',
      now: () => t,
    });
    return { v, calls };
  };

  it.each([['Jarbas.'], ['Ei, Jarbas!'], ['Hey jarbas'], ['Jarvas']])('accepts %j and reports its time', async (text) => {
    const { v, calls } = make(stdout(text));
    expect(await v(pcm)).toEqual({ ok: true, text: expect.any(String), ms: 250 });
    expect(calls[0]!.model).toBe('base');
  });

  it.each([['Barbas.'], ['Jacaré'], ['Garrafas'], ['Jamais'], ['Jabaquara'], ['Carbonara'], ['']])('refuses %j', async (text) => {
    const { v } = make(stdout(text));
    const r = await v(pcm);
    expect(r).toMatchObject({ ok: false, reason: 'no_match', ms: 250 });
  });

  it('whisper timeout/abort → timeout, any other failure → error, never ok', async () => {
    expect(await make({ ok: false, reason: 'timeout' }).v(pcm)).toMatchObject({ ok: false, reason: 'timeout', text: '' });
    expect(await make({ ok: false, reason: 'aborted' }).v(pcm)).toMatchObject({ ok: false, reason: 'timeout' });
    expect(await make({ ok: false, reason: 'error' }).v(pcm)).toMatchObject({ ok: false, reason: 'error' });
    expect(await make({ ok: false, reason: 'missing' }).v(pcm)).toMatchObject({ ok: false, reason: 'error' });
  });
});

describe('runWakeVerify (the deadline around any verifier)', () => {
  it('passes an ok through with its time', async () => {
    expect(await runWakeVerify(async () => ({ ok: true, text: 'jarbas', ms: 321 }), pcm, 500)).toMatchObject({ ok: true, ms: 321 });
  });

  it('a refusal stays a refusal', async () => {
    expect(await runWakeVerify(async () => ({ ok: false, text: 'barbas', ms: 90, reason: 'no_match' }), pcm, 500)).toMatchObject({ ok: false, reason: 'no_match' });
  });

  it('a verifier slower than the deadline is refused as a timeout and aborted', async () => {
    let aborted = false;
    const slow: VerifyWake = (_p, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener('abort', () => (aborted = true));
        setTimeout(() => resolve({ ok: true, text: 'jarbas', ms: 5000 }), 300);
      });
    const r = await runWakeVerify(slow, pcm, 30);
    expect(r).toMatchObject({ ok: false, reason: 'timeout', text: '' });
    expect(aborted).toBe(true);
  });

  it('a throwing verifier is a refusal (error), never a wake and never a rejection', async () => {
    const r = await runWakeVerify(async () => {
      throw new Error('boom');
    }, pcm, 500);
    expect(r).toMatchObject({ ok: false, reason: 'error', text: '' });
  });

  it('only `true` is ok; a nonsense ok is not', async () => {
    expect((await runWakeVerify((async () => ({ ok: 'yes', text: '', ms: 1 })) as never, pcm, 500)).ok).toBe(false);
  });

  it('the default deadline fits the pre-roll the window keeps (~1.5 s)', () => {
    expect(WAKE_VERIFY_TIMEOUT_MS).toBeLessThanOrEqual(1500);
  });
});

describe('wakeVerifyTimeoutFor', () => {
  it('1.2 s up to 2 s of audio, +300 ms per extra second, capped at 3 s', async () => {
    const { wakeVerifyTimeoutFor } = await import('../../src/main/voice/wake-verify');
    expect(wakeVerifyTimeoutFor(16_000)).toBe(1_200);
    expect(wakeVerifyTimeoutFor(32_000)).toBe(1_200);
    expect(wakeVerifyTimeoutFor(64_000)).toBe(1_800);
    expect(wakeVerifyTimeoutFor(160_000)).toBe(3_000);
    expect(wakeVerifyTimeoutFor(Number.NaN)).toBe(1_200);
  });
});

describe('whisperWakeVerifier: the wake word must start the utterance', () => {
  it('accepts "Jarbas, …" and "Ei Jarbas …", refuses a mention mid-sentence', async () => {
    const { whisperWakeVerifier } = await import('../../src/main/voice/wake-verify');
    const mk = (text: string) =>
      whisperWakeVerifier({ transcribe: async () => ({ ok: true, text, cpu: false }) as never, has: () => true, configured: () => 'medium' });
    const pcm = new Int16Array(16_000);
    expect((await mk('Jarbas, que horas são?')(pcm)).ok).toBe(true);
    expect((await mk('Ei Jarbas, toca música.')(pcm)).ok).toBe(true);
    expect((await mk('Jaarbas.')(pcm)).ok).toBe(true);
    expect((await mk('Tá respondendo ao Jarbas, sim.')(pcm)).ok).toBe(false);
    expect((await mk('Eu falei com o Jarbas ontem.')(pcm)).ok).toBe(false);
  });
});
