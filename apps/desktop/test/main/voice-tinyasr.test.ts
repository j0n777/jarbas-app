import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AsrChild, type TinyAsrFiles, TinyAsrEngine } from '../../src/main/voice/tinyasr';

const FILES: TinyAsrFiles = { wasm: { 'mt-relaxed': 'a.wasm', mt: 'b.wasm', 'st-relaxed': 'c.wasm', st: 'd.wasm' }, model: 'm.gz', vad: 'v.gz' };
const CONTEXT = { title: 't', description: '', score: 9 };
const pcm = () => new Int16Array([16384, -16384]);

/** A worker process driven by the test. */
class Child implements AsrChild {
  readonly posted: Record<string, unknown>[] = [];
  killed = false;
  #message: (m: unknown) => void = () => {};
  #exit: () => void = () => {};
  post(m: unknown): void {
    this.posted.push(m as Record<string, unknown>);
  }
  kill(): void {
    this.killed = true;
  }
  on(message: (m: unknown) => void, exit: () => void): void {
    this.#message = message;
    this.#exit = exit;
  }
  emit(m: unknown): void {
    this.#message(m);
  }
  exit(): void {
    this.#exit();
  }
  ready(): void {
    this.emit({ type: 'ready', loadMs: 5 });
  }
  get jobs(): Record<string, unknown>[] {
    return this.posted.filter((m) => m.type === 'transcribe');
  }
  answer(text: string, i = this.jobs.length - 1): void {
    this.emit({ type: 'result', id: this.jobs[i]!.id, text });
  }
}

afterEach(() => vi.useRealTimers());

function setup() {
  const children: Child[] = [];
  const events: string[] = [];
  const engine = new TinyAsrEngine({
    spawn: () => {
      const c = new Child();
      children.push(c);
      return c;
    },
    processors: 8,
    usable: () => true,
    onStart: () => events.push('start'),
    onCrash: () => events.push('crash'),
    onGaveUp: () => events.push('gave_up'),
  });
  const up = async () => {
    const started = engine.start(FILES);
    children.at(-1)!.ready();
    expect(await started).toBe(true);
    return children.at(-1)!;
  };
  return { engine, children, events, up };
}

describe('TinyAsrEngine', () => {
  it('loads once, stays loaded, and sends the audio as float samples with the context', async () => {
    const t = setup();
    const c = await t.up();
    expect(c.posted[0]).toEqual({ type: 'load', wasm: 'a.wasm', model: 'm.gz', vad: 'v.gz', threads: 4 });
    expect(await t.engine.start(FILES)).toBe(true);
    expect(t.children).toHaveLength(1);
    const run = t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 1000 });
    expect(c.jobs[0]).toMatchObject({ context: CONTEXT, pcm: Float32Array.from([0.5, -0.5]) });
    c.answer('oi');
    expect(await run).toEqual({ ok: true, text: 'oi' });
  });

  it('runs one job at a time; an aborted one never reaches the worker', async () => {
    const t = setup();
    const c = await t.up();
    const first = t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 1000 });
    const abort = new AbortController();
    const second = t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 1000, signal: abort.signal });
    expect(c.jobs).toHaveLength(1);
    abort.abort();
    expect(await second).toEqual({ ok: false, reason: 'aborted' });
    c.answer('um');
    expect(await first).toEqual({ ok: true, text: 'um' });
    expect(c.jobs).toHaveLength(1);
  });

  it('an abort in flight answers at once; the late result is dropped and the next job follows', async () => {
    const t = setup();
    const c = await t.up();
    const abort = new AbortController();
    const first = t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 1000, signal: abort.signal });
    abort.abort();
    expect(await first).toEqual({ ok: false, reason: 'aborted' });
    const second = t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 1000 });
    c.answer('velho', 0);
    c.answer('novo');
    expect(await second).toEqual({ ok: true, text: 'novo' });
  });

  it('a timeout kills the worker and a fresh one is loaded', async () => {
    vi.useFakeTimers();
    const t = setup();
    const c = await t.up();
    const run = t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1001);
    expect(await run).toEqual({ ok: false, reason: 'timeout' });
    expect(c.killed).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.children).toHaveLength(2);
    expect(t.engine.ready).toBe(false);
    t.children[1]!.ready();
    expect(t.engine.ready).toBe(true);
  });

  it('restarts after a crash with backoff, and gives up after too many', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.up();
    const run = t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 60_000 });
    t.children[0]!.exit();
    expect(await run).toEqual({ ok: false, reason: 'error' });
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.children).toHaveLength(i + 1);
      t.children[i]!.ready();
      t.children[i]!.exit();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.children).toHaveLength(4);
    expect(t.events.at(-1)).toBe('gave_up');
    expect(t.engine.gaveUp).toBe(true);
    expect(await t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 1000 })).toEqual({ ok: false, reason: 'error' });
  });

  it('a load that fails answers false; stop() ends the worker and pending jobs', async () => {
    const t = setup();
    const started = t.engine.start(FILES);
    t.children[0]!.emit({ type: 'error', message: 'bad model' });
    t.children[0]!.exit();
    expect(await started).toBe(false);
    await t.engine.stop();
    expect(await t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 1000 })).toEqual({ ok: false, reason: 'missing' });
    const c = await t.up();
    const run = t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 1000 });
    await t.engine.stop();
    expect(await run).toEqual({ ok: false, reason: 'aborted' });
    expect(c.killed).toBe(true);
  });

  it('a job asked while it loads waits for the load', async () => {
    const t = setup();
    void t.engine.start(FILES);
    const run = t.engine.transcribe(pcm(), { context: CONTEXT, timeoutMs: 1000 });
    expect(t.children[0]!.jobs).toHaveLength(0);
    t.children[0]!.ready();
    t.children[0]!.answer('pronto');
    expect(await run).toEqual({ ok: true, text: 'pronto' });
  });
});
