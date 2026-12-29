/*
 * The HUD's interface sounds: short tones made with WebAudio oscillators (no file, nothing from a third party). OFF by
 * default, with a toggle that is remembered. Nothing plays unless the user turned them on AND an AudioContext exists
 * (never in tests: jsdom has none, and the tests inject a fake).
 */
export type SoundKind = 'boot' | 'pulse' | 'confirm' | 'error';
export interface Tone {
  freq: number;
  /** Start offset and length, ms. */
  at: number;
  ms: number;
  type: 'sine' | 'triangle' | 'square';
  gain: number;
}

/** Quiet by design: the loudest tone peaks at 0.06. */
export const SOUND_TONES: Readonly<Record<SoundKind, readonly Tone[]>> = {
  boot: [
    { freq: 220, at: 0, ms: 260, type: 'sine', gain: 0.05 },
    { freq: 330, at: 140, ms: 260, type: 'sine', gain: 0.05 },
    { freq: 660, at: 320, ms: 420, type: 'triangle', gain: 0.045 },
  ],
  pulse: [{ freq: 880, at: 0, ms: 90, type: 'sine', gain: 0.025 }],
  confirm: [
    { freq: 520, at: 0, ms: 120, type: 'triangle', gain: 0.05 },
    { freq: 520, at: 170, ms: 120, type: 'triangle', gain: 0.05 },
  ],
  error: [
    { freq: 180, at: 0, ms: 220, type: 'square', gain: 0.03 },
    { freq: 140, at: 200, ms: 260, type: 'square', gain: 0.03 },
  ],
};

/** The slice of the Web Audio API the player uses (an `AudioContext` satisfies it; tests pass a fake). */
export interface AudioContextLike {
  readonly currentTime: number;
  readonly destination: unknown;
  createOscillator(): { type: string; frequency: { value: number }; connect(n: unknown): void; start(t: number): void; stop(t: number): void };
  createGain(): { gain: { setValueAtTime(v: number, t: number): void; linearRampToValueAtTime(v: number, t: number): void }; connect(n: unknown): void };
  resume?(): Promise<void>;
  close?(): Promise<void>;
}

export const SOUNDS_KEY = 'jarbas.hud.sounds';
const defaultMake = (): AudioContextLike | undefined => {
  const C = typeof window !== 'undefined' ? (window as unknown as { AudioContext?: new () => AudioContextLike }).AudioContext : undefined;
  return C ? new C() : undefined;
};

export class HudSounds {
  readonly #make: () => AudioContextLike | undefined;
  #ctx: AudioContextLike | undefined;
  #on = false;

  constructor(make: () => AudioContextLike | undefined = defaultMake, on = false) {
    this.#make = make;
    this.#on = on;
  }

  get enabled(): boolean {
    return this.#on;
  }

  setEnabled(on: boolean): void {
    this.#on = on;
    if (!on) {
      void this.#ctx?.close?.();
      this.#ctx = undefined;
    }
  }

  /** Plays the sound if they are on; true when tones were scheduled. */
  play(kind: SoundKind): boolean {
    if (!this.#on) return false;
    try {
      this.#ctx ??= this.#make();
      const ctx = this.#ctx;
      if (!ctx) return false;
      void ctx.resume?.();
      const t0 = ctx.currentTime;
      for (const tone of SOUND_TONES[kind]) {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = tone.type;
        osc.frequency.value = tone.freq;
        const start = t0 + tone.at / 1000;
        const end = start + tone.ms / 1000;
        g.gain.setValueAtTime(0, start);
        g.gain.linearRampToValueAtTime(tone.gain, start + 0.012);
        g.gain.linearRampToValueAtTime(0, end);
        osc.connect(g);
        g.connect(ctx.destination);
        osc.start(start);
        osc.stop(end + 0.02);
      }
      return true;
    } catch {
      return false;
    }
  }
}

/** The remembered toggle: absent or anything but "1" is off. */
export function loadSoundsPref(storage: Pick<Storage, 'getItem'> | undefined = safeStorage()): boolean {
  try {
    return storage?.getItem(SOUNDS_KEY) === '1';
  } catch {
    return false;
  }
}
export function saveSoundsPref(on: boolean, storage: Pick<Storage, 'setItem'> | undefined = safeStorage()): void {
  try {
    storage?.setItem(SOUNDS_KEY, on ? '1' : '0');
  } catch {
    /* no storage: the toggle just is not remembered */
  }
}
function safeStorage(): Storage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}
