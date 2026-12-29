import { describe, expect, it } from 'vitest';
import type { EngineSet } from '../../src/main/voice/engines';
import { LatencyTracker } from '../../src/main/voice/latency';
import type { RunResult } from '../../src/main/voice/runner';
import { WhisperEngine } from '../../src/main/voice/whisper';
import type { PersistentWhisper, ServerResult } from '../../src/main/voice/whisper-server';

const set: EngineSet = {
  whisper: [
    { command: 'C:\\w\\cuda.exe', argsPrefix: [], variant: 'cuda', extraEnv: {} },
    { command: 'C:\\w\\cpu.exe', argsPrefix: [], variant: 'cpu', extraEnv: {} },
  ],
  models: { tiny: 'C:\\m\\tiny.bin', small: 'C:\\m\\small.bin' },
  voices: {},
};
const pcm = new Int16Array(16_000).fill(500);
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false });

function harness(server: Partial<PersistentWhisper & { result: ServerResult }> | undefined) {
  const cli: string[] = [];
  const asked: { stage: string; fast: boolean; timeoutMs: number }[] = [];
  const logs: Record<string, unknown>[] = [];
  const srv: PersistentWhisper | undefined = server && {
    ready: server.ready ?? true,
    model: server.model ?? 'small',
    transcribe: async (_wav, o) => {
      asked.push({ stage: o.stage, fast: o.fast, timeoutMs: o.timeoutMs });
      return server.result ?? { ok: true, text: ' texto do servidor', cpu: false };
    },
  };
  const e = new WhisperEngine({
    set: () => set,
    cwd: 'C:\\x',
    run: async (spec) => (cli.push(spec.command), ok('texto da CLI')),
    ...(srv ? { server: () => srv } : {}),
    log: (m, x) => void logs.push({ m, ...x }),
  });
  return { e, cli, asked, logs };
}

describe('WhisperEngine with the persistent engine (voz-fluida)', () => {
  it('a ready server holding the asked model takes the final AND the live partial; the CLI is not spawned', async () => {
    const h = harness({});
    expect(await h.e.transcribe(pcm, 'small', 'final', undefined, 1000)).toEqual({ ok: true, text: ' texto do servidor', cpu: false });
    expect(await h.e.transcribe(pcm, 'small', 'partial')).toEqual({ ok: true, text: ' texto do servidor', cpu: false });
    expect(h.cli).toEqual([]);
    // a command-length final decodes greedily without fallback; a long dictation does not
    expect(h.asked[0]).toMatchObject({ stage: 'final', fast: true });
    expect(h.asked[1]).toMatchObject({ stage: 'partial', fast: false });
    expect(h.logs[0]).toMatchObject({ m: 'voice: whisper call', variant: 'server', stage: 'final', ok: true });
    expect(JSON.stringify(h.logs)).not.toMatch(/texto do servidor/); // numbers and codes only, never text
  });

  it('a final longer than the command limit is not "fast"', async () => {
    const h = harness({});
    await h.e.transcribe(new Int16Array(16_000 * 12), 'small', 'final', undefined, 12_000);
    expect(h.asked[0]!.fast).toBe(false);
  });

  it('no server / not ready / another model: the per-call CLI as before (final: CUDA build first)', async () => {
    for (const s of [undefined, { ready: false }, { model: 'medium' as const }]) {
      const h = harness(s);
      const r = await h.e.transcribe(pcm, 'small', 'final');
      expect(r).toMatchObject({ ok: true, text: 'texto da CLI' });
      expect(h.cli).toEqual(['C:\\w\\cuda.exe']);
    }
  });

  it('a final the server could not answer (error / refused) falls back to the CLI once', async () => {
    const h = harness({ result: { ok: false, reason: 'error' } });
    expect(await h.e.transcribe(pcm, 'small', 'final')).toMatchObject({ ok: true, text: 'texto da CLI' });
    expect(h.cli).toEqual(['C:\\w\\cuda.exe']);
  });

  it('a timeout or an abort on the server is the answer: no second (slow) attempt on the CLI', async () => {
    const t = harness({ result: { ok: false, reason: 'timeout' } });
    expect(await t.e.transcribe(pcm, 'small', 'final')).toEqual({ ok: false, reason: 'timeout' });
    const a = harness({ result: { ok: false, reason: 'aborted' } });
    expect(await a.e.transcribe(pcm, 'small', 'final')).toEqual({ ok: false, reason: 'aborted' });
    expect(t.cli).toEqual([]);
    expect(a.cli).toEqual([]);
  });

  it('a live partial the server could not answer is skipped, never run as a slow CPU pass of the big model', async () => {
    const h = harness({ result: { ok: false, reason: 'error' } });
    expect(await h.e.transcribe(pcm, 'small', 'partial')).toEqual({ ok: false, reason: 'error' });
    const none = harness(undefined);
    expect(await none.e.transcribe(pcm, 'small', 'partial')).toEqual({ ok: false, reason: 'error' });
    expect(h.cli).toEqual([]);
    expect(none.cli).toEqual([]);
    // the CPU tiny partial (no persistent engine) still works
    expect(await none.e.transcribe(pcm, 'tiny', 'partial')).toMatchObject({ ok: true, text: 'texto da CLI' });
    expect(none.cli).toEqual(['C:\\w\\cpu.exe']);
  });

  it('the CPU flag of the server reaches the caller (the "transcrição em CPU" notice)', async () => {
    const h = harness({ result: { ok: true, text: 'x', cpu: true } });
    expect(await h.e.transcribe(pcm, 'small', 'final')).toMatchObject({ ok: true, cpu: true });
  });
});

describe('LatencyTracker', () => {
  it('splits the time after the user stopped into final / brain / tts / total; the caption time from the turn opening', () => {
    let t = 1000;
    const l = new LatencyTracker(() => t);
    l.mark('turn_open');
    t += 700;
    l.mark('first_partial');
    t += 300;
    l.mark('first_partial'); // only the first counts
    t += 2000;
    l.mark('speech_end');
    t += 600;
    l.mark('final_text');
    t += 1800;
    l.mark('brain_first');
    t += 400;
    l.mark('audio_first');
    expect(l.summary()).toEqual({ firstPartialMs: 700, finalMs: 600, brainMs: 1800, ttsMs: 400, totalMs: 2800 });
  });

  it('a turn without a mark leaves that number out; turn_open starts over; clear forgets', () => {
    let t = 0;
    const l = new LatencyTracker(() => t);
    l.mark('speech_end');
    t = 500;
    l.mark('audio_first');
    expect(l.summary()).toEqual({ totalMs: 500 });
    l.mark('turn_open');
    expect(l.has('speech_end')).toBe(false);
    l.mark('speech_end');
    l.clear();
    expect(l.summary()).toEqual({});
  });

  it('never a negative span (a mark out of order is dropped)', () => {
    let t = 50;
    const l = new LatencyTracker(() => t);
    l.mark('audio_first');
    t = 100;
    l.mark('speech_end');
    expect(l.summary()).toEqual({});
  });
});
