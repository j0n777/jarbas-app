import { type GgmlModel, parseWhisperOutput, stripLeadingWakeToken } from '@jarbas/voice';
import type { WhisperOutcome } from './whisper';

/**
 * Stage 2 of the two-stage word wake: the ~1.6 s around a stage-1 candidate is transcribed and accepted only when the
 * words contain "Jarbas" (matchesWakeWord). `text` is for the caller's decision only — it is never logged nor audited
 * (counts only: spec §5). The engine behind it is replaceable (today whisper-cli per call; later the persistent engine).
 */
export interface WakeVerifyResult {
  ok: boolean;
  /** What was heard (empty on a failure). Never leaves main's memory. */
  text: string;
  /** Wall time of the check. */
  ms: number;
  /** Why it was refused (absent when ok). */
  reason?: WakeRejectReason;
}
export type WakeRejectReason = 'no_match' | 'timeout' | 'error';
/** `signal` aborts the check (a timeout, a disable); a verifier that cannot be aborted may ignore it. */
export type VerifyWake = (pcm16k: Int16Array, signal?: AbortSignal) => Promise<WakeVerifyResult>;

/**
 * The wake's latency budget for stage 2: a check slower than this refuses the candidate (never wakes late: the pre-roll
 * the window keeps for the turn lasts ~1.5 s after the trigger).
 */
export const WAKE_VERIFY_TIMEOUT_MS = 1_200;

/**
 * The deadline for one clip: whole one-breath commands (up to ~7 s) take longer to decode than a lone "Jarbas" (real
 * run, medium on the GPU: ~380 ms median for ~2 s clips). 1.2 s up to 2 s of audio, +300 ms per extra second, at most 3 s.
 */
export function wakeVerifyTimeoutFor(samples: number, sampleRate = 16_000): number {
  const s = Number.isFinite(samples) && samples > 0 ? samples / sampleRate : 0;
  return Math.min(3_000, Math.round(WAKE_VERIFY_TIMEOUT_MS + Math.max(0, s - 2) * 300));
}
/** Smallest models first: a wake check needs one word, not accuracy on a dictation. */
const PREFERRED_MODELS: readonly GgmlModel[] = ['base', 'tiny'];

export interface WhisperVerifierOptions {
  transcribe(pcm: Int16Array, model: GgmlModel, signal?: AbortSignal): Promise<WhisperOutcome>;
  /** Whether the model file is installed. */
  has(model: GgmlModel): boolean;
  /** The model the user configured (the fallback when neither `base` nor `tiny` is installed). */
  configured(): GgmlModel;
  now?(): number;
}

/** The model of the check: `base`, else `tiny`, else the configured one. */
export function wakeVerifyModel(has: (m: GgmlModel) => boolean, configured: GgmlModel): GgmlModel {
  return PREFERRED_MODELS.find((m) => has(m)) ?? configured;
}

/** The existing whisper path (the final pass: Portuguese, the "Jarbas…" prompt, greedy decoding) as a VerifyWake. */
export function whisperWakeVerifier(o: WhisperVerifierOptions): VerifyWake {
  const now = o.now ?? Date.now;
  return async (pcm, signal) => {
    const t0 = now();
    const r = await o.transcribe(pcm, wakeVerifyModel(o.has, o.configured()), signal);
    const ms = Math.max(0, Math.round(now() - t0));
    if (!r.ok) return { ok: false, text: '', ms, reason: r.reason === 'timeout' || r.reason === 'aborted' ? 'timeout' : 'error' };
    const text = parseWhisperOutput(r.text);
    // like Alexa: the utterance must START with the wake word ("Jarbas, …", "Ei Jarbas …"); a "Jarbas" mid-sentence is talk about him
    return stripLeadingWakeToken(text) !== undefined ? { ok: true, text, ms } : { ok: false, text, ms, reason: 'no_match' };
  };
}

/** The same check on the fast engine (its transcript with the names already spelled right). */
export function tinyAsrWakeVerifier(o: { transcribe(pcm: Int16Array, signal?: AbortSignal): Promise<{ ok: true; text: string } | { ok: false; reason: string }>; now?(): number }): VerifyWake {
  const now = o.now ?? Date.now;
  return async (pcm, signal) => {
    const t0 = now();
    const r = await o.transcribe(pcm, signal);
    const ms = Math.max(0, Math.round(now() - t0));
    if (!r.ok) return { ok: false, text: '', ms, reason: r.reason === 'timeout' || r.reason === 'aborted' ? 'timeout' : 'error' };
    const text = parseWhisperOutput(r.text);
    return stripLeadingWakeToken(text) !== undefined ? { ok: true, text, ms } : { ok: false, text, ms, reason: 'no_match' };
  };
}

/**
 * Runs a verifier under a hard deadline: past `timeoutMs` the candidate is refused (and the verifier aborted); a throw is
 * a refusal too. Never rejects, never wakes on a failure.
 */
export async function runWakeVerify(verify: VerifyWake, pcm: Int16Array, timeoutMs = WAKE_VERIFY_TIMEOUT_MS, now: () => number = Date.now): Promise<WakeVerifyResult> {
  const t0 = now();
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<WakeVerifyResult>((resolve) => {
    timer = setTimeout(() => {
      ctl.abort();
      resolve({ ok: false, text: '', ms: Math.max(0, Math.round(now() - t0)), reason: 'timeout' });
    }, timeoutMs);
  });
  try {
    const r = await Promise.race([verify(pcm, ctl.signal), deadline]);
    return { ...r, ok: r.ok === true, ms: Number.isFinite(r.ms) ? Math.max(0, Math.round(r.ms)) : Math.max(0, Math.round(now() - t0)) };
  } catch {
    return { ok: false, text: '', ms: Math.max(0, Math.round(now() - t0)), reason: 'error' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
