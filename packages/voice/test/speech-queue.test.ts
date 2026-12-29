import { afterEach, describe, expect, it, vi } from 'vitest';
import { SENTENCE_TIMEOUT_BASE_MS, SENTENCE_TIMEOUT_PER_CHAR_MS, SPEECH_QUEUE_MAX, SpeechQueue } from '../src/speech-queue';

const tick = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  const spoken: string[] = [];
  const busy: boolean[] = [];
  const pending: { text: string; signal: AbortSignal; done(): void }[] = [];
  const q = new SpeechQueue(
    (text, signal) =>
      new Promise<void>((resolve) => {
        spoken.push(text);
        pending.push({ text, signal, done: resolve });
        signal.addEventListener('abort', () => resolve(), { once: true });
      }),
    (b) => busy.push(b),
  );
  return { q, spoken, busy, pending };
}

describe('SpeechQueue', () => {
  it('speaks one sentence at a time, in order, and reports busy once', async () => {
    const { q, spoken, busy, pending } = setup();
    q.enqueue('Primeira. Segunda.');
    await tick();
    expect(spoken).toEqual(['Primeira.']);
    expect(q.busy).toBe(true);
    pending[0]!.done();
    await tick();
    expect(spoken).toEqual(['Primeira.', 'Segunda.']);
    pending[1]!.done();
    await tick();
    expect(busy).toEqual([true, false]);
    expect(q.busy).toBe(false);
  });

  it('clear() aborts the current sentence and drops the rest (barge-in, "parar")', async () => {
    const { q, spoken, busy, pending } = setup();
    q.enqueue('Um. Dois. Três.');
    await tick();
    q.clear();
    expect(pending[0]!.signal.aborted).toBe(true);
    await tick();
    expect(spoken).toEqual(['Um.']);
    expect(busy).toEqual([true, false]);
  });

  it('a failing synth goes on with the next sentence', async () => {
    const said: string[] = [];
    const q = new SpeechQueue(async (t) => {
      said.push(t);
      if (t === 'Falha.') throw new Error('piper parou');
    }, () => {});
    q.enqueue('Falha. Depois.');
    await tick();
    await tick();
    expect(said).toEqual(['Falha.', 'Depois.']);
  });

  it(`keeps at most ${SPEECH_QUEUE_MAX} sentences waiting`, async () => {
    const { q, spoken, pending } = setup();
    q.enqueue(Array.from({ length: 200 }, (_, i) => `F${i}.`).join(' '));
    for (let i = 0; i < 100; i++) {
      await tick();
      pending.at(-1)?.done();
    }
    await tick();
    expect(spoken.length).toBe(SPEECH_QUEUE_MAX);
    expect(q.busy).toBe(false);
  });

  it('a synth that throws synchronously, and a throwing onBusy, do not wedge the queue', async () => {
    const said: string[] = [];
    const q = new SpeechQueue(
      ((t: string) => {
        said.push(t);
        if (t === 'A.') throw new Error('sync');
        return Promise.resolve();
      }) as never,
      () => {
        throw new Error('ui');
      },
    );
    q.enqueue('A. B.');
    await tick();
    await tick();
    expect(said).toEqual(['A.', 'B.']);
    expect(q.busy).toBe(false);
    q.enqueue('C.');
    await tick();
    expect(said).toEqual(['A.', 'B.', 'C.']);
  });

  it('after clear(), new text is spoken again; empty text does nothing', async () => {
    const { q, spoken, busy, pending } = setup();
    q.enqueue('   ');
    await tick();
    expect(busy).toEqual([]);
    q.enqueue('Um.');
    await tick();
    q.clear();
    await tick();
    q.enqueue('Dois.');
    await tick();
    expect(spoken).toEqual(['Um.', 'Dois.']);
    pending[1]!.done();
    await tick();
    expect(busy).toEqual([true, false, true, false]);
  });

  it('every sentence handed to the synth is a single line', async () => {
    const { q, spoken, pending } = setup();
    q.enqueue(`linha um\nlinha dois\r\n. três${String.fromCharCode(0x2029)}quatro`);
    for (let i = 0; i < 4; i++) {
      await tick();
      pending.at(-1)?.done();
    }
    expect(spoken.length).toBeGreaterThan(0);
    const breaks = ['\n', '\r', String.fromCharCode(0x2028), String.fromCharCode(0x2029)];
    for (const s of spoken) for (const b of breaks) expect(s.includes(b)).toBe(false);
  });
});

describe('SpeechQueue never stays busy (review I1)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const never = (said: string[]) => (t: string) => {
    said.push(t);
    return new Promise<void>(() => {});
  };

  it('clear() releases the queue at once even if the synth ignores the signal', async () => {
    const said: string[] = [];
    const busy: boolean[] = [];
    const q = new SpeechQueue(never(said), (b) => busy.push(b));
    q.enqueue('Um. Dois.');
    await tick();
    expect(q.busy).toBe(true);
    q.clear();
    await tick();
    expect(q.busy).toBe(false);
    expect(busy).toEqual([true, false]);
    q.enqueue('Três.');
    await tick();
    expect(said).toEqual(['Um.', 'Três.']);
    q.clear();
  });

  it('a synth that never settles is aborted by the per-sentence timeout (default timers, faked)', async () => {
    vi.useFakeTimers();
    const said: string[] = [];
    const signals: AbortSignal[] = [];
    const q = new SpeechQueue(
      (t, signal) => {
        signals.push(signal);
        return never(said)(t);
      },
      () => {},
    );
    q.enqueue('Um. Dois.');
    await vi.advanceTimersByTimeAsync(0);
    expect(said).toEqual(['Um.']);
    const limit = SENTENCE_TIMEOUT_BASE_MS + SENTENCE_TIMEOUT_PER_CHAR_MS * 'Um.'.length;
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(said).toEqual(['Um.']);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(said).toEqual(['Um.', 'Dois.']);
    const limit2 = SENTENCE_TIMEOUT_BASE_MS + SENTENCE_TIMEOUT_PER_CHAR_MS * 'Dois.'.length;
    await vi.advanceTimersByTimeAsync(limit2 - 1);
    expect(q.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(q.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('timeouts and timer functions are injectable; a finished sentence clears its timer', async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const cleared: unknown[] = [];
    const said: string[] = [];
    let finish: (() => void) | undefined;
    const q = new SpeechQueue(
      (t) => {
        said.push(t);
        return t === 'Rápida.' ? new Promise<void>((r) => (finish = r)) : new Promise<void>(() => {});
      },
      () => {},
      {
        timeouts: { baseMs: 100, perCharMs: 10 },
        setTimeout: (fn, ms) => timers.push({ fn, ms }),
        clearTimeout: (h) => cleared.push(h),
      },
    );
    q.enqueue('Rápida. Presa.');
    await tick();
    expect(timers[0]!.ms).toBe(100 + 10 * 'Rápida.'.length);
    finish!();
    await tick();
    expect(cleared).toEqual([1]);
    expect(said).toEqual(['Rápida.', 'Presa.']);
    expect(q.busy).toBe(true);
    timers[1]!.fn();
    await tick();
    expect(q.busy).toBe(false);
    expect(cleared).toEqual([1, 2]);
  });

  it('a synth that rejects after being aborted is not an unhandled rejection', async () => {
    let fail: ((e: Error) => void) | undefined;
    const q = new SpeechQueue(() => new Promise<void>((_r, reject) => (fail = reject)), () => {});
    q.enqueue('Um.');
    await tick();
    q.clear();
    await tick();
    fail!(new Error('tarde'));
    await tick();
    expect(q.busy).toBe(false);
  });
});
