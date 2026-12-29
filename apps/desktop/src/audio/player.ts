import { rms, toDb } from '@jarbas/voice';

type SinkContext = AudioContext & { setSinkId?(id: string): Promise<void> };

/** The metallic effect: reflections so short (ms) that they colour the voice instead of echoing; gains at full effect. */
const ROBOT_TAPS: readonly { ms: number; gain: number }[] = [
  { ms: 8, gain: 0.45 },
  { ms: 17, gain: 0.28 },
  { ms: 31, gain: 0.14 },
];

/** Plays Piper's PCM in order; reports idle/busy edges; knows its own output level (the echo gate). */
export class Player {
  #ctx: SinkContext | undefined;
  #end = 0;
  readonly #sources = new Set<AudioBufferSourceNode>();
  #chunks: { start: number; end: number; db: number }[] = [];
  #idle = true;
  #sink: string | null = null;
  #fx: { robot: number; input: AudioNode } | undefined;

  constructor(private readonly onIdle: (idle: boolean) => void) {}

  #context(): SinkContext {
    if (!this.#ctx) {
      this.#ctx = new AudioContext() as SinkContext;
      if (this.#sink) void this.#ctx.setSinkId?.(this.#sink).catch(() => {});
    }
    return this.#ctx;
  }

  setSink(id: string | null): void {
    if (id === this.#sink) return;
    this.#sink = id;
    if (this.#ctx) void this.#ctx.setSinkId?.(id ?? '').catch(() => {});
  }

  /** Where the voice goes: straight out, or through the metallic effect (a chain per amount, rebuilt only when it changes). */
  #output(ctx: AudioContext, robot: number): AudioNode {
    if (robot <= 0) return ctx.destination;
    if (this.#fx?.robot === robot) return this.#fx.input;
    const input = ctx.createGain();
    // the reflections add up to the dry voice: leave room for them
    const total = ROBOT_TAPS.reduce((a, t) => a + t.gain * robot, 1);
    input.gain.value = 1 / total;
    input.connect(ctx.destination);
    for (const t of ROBOT_TAPS) {
      const delay = ctx.createDelay(0.1);
      delay.delayTime.value = t.ms / 1000;
      const gain = ctx.createGain();
      gain.gain.value = t.gain * robot;
      input.connect(delay).connect(gain).connect(ctx.destination);
    }
    this.#fx = { robot, input };
    return input;
  }

  play(pcm: Int16Array, sampleRate: number, robot = 0): void {
    if (pcm.length === 0) return;
    const ctx = this.#context();
    void ctx.resume().catch(() => {});
    const buf = ctx.createBuffer(1, pcm.length, sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i]! / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.#output(ctx, robot));
    const start = Math.max(ctx.currentTime + 0.02, this.#end);
    src.start(start);
    this.#end = start + buf.duration;
    this.#chunks.push({ start, end: this.#end, db: toDb(rms(ch)) });
    this.#sources.add(src);
    src.onended = () => {
      this.#sources.delete(src);
      if (this.#sources.size === 0) this.#setIdle(true);
    };
    this.#setIdle(false);
  }

  stop(): void {
    for (const s of this.#sources) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        // already stopped
      }
    }
    this.#sources.clear();
    this.#chunks = [];
    this.#end = 0;
    this.#setIdle(true);
  }

  /** dBFS of what is playing right now (-120 when silent). */
  levelDb(): number {
    const t = this.#ctx?.currentTime ?? 0;
    this.#chunks = this.#chunks.filter((c) => c.end > t);
    return this.#chunks.find((c) => c.start <= t)?.db ?? -120;
  }

  /** The short "online" sound (spec §2 step 4). */
  chime(): void {
    const ctx = this.#context();
    void ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    for (const [i, freq] of [880, 1320].entries()) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.12, now + i * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.09 + 0.08);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + i * 0.09);
      osc.stop(now + i * 0.09 + 0.09);
    }
  }

  close(): void {
    this.stop();
    void this.#ctx?.close();
    this.#ctx = undefined;
    this.#fx = undefined;
  }

  #setIdle(v: boolean): void {
    if (v === this.#idle) return;
    this.#idle = v;
    this.onIdle(v);
  }
}
