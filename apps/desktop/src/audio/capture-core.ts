import { BackgroundModel, ClapDetector, FRAME_SAMPLES, rms, toDb } from '@jarbas/voice';

/** What the worklet posts to the page (never to main: the page decides what crosses the IPC boundary). */
export type WorkletOut =
  /** `captured`: the frame was recorded while capture was on (the page sends PCM to main only for those). */
  | { t: 'frame'; samples: Float32Array; levelDb: number; above: boolean; captured: boolean }
  | { t: 'clap'; peakDb: number; claps?: 3 };

/** What the page tells the worklet. Unknown or ill-typed fields are ignored. */
export interface WorkletControl {
  capture?: boolean;
  claps?: boolean;
  clapSensitivity?: number;
  /** The Jarbas is speaking (eco-gate inside the clap detector). */
  playback?: boolean;
  /** Plan 3R: three claps as their own event (ClapDetector.setTriple). */
  triple?: boolean;
}

/**
 * Stage 1 of the cascade (spec §2), on the audio thread: energy against the adaptive background and the clap detector
 * on every render quantum. Every 512-sample frame goes to the PAGE (never to main) with `above` (over the background:
 * the page runs Silero only then, probability 0 otherwise) and `captured` (recorded during a listening turn: the only
 * frames the page may forward to main). The page needs the quiet frames too: the wake word's 1.5 s look-back must be
 * continuous audio, like the stream the model was trained and verified on. Pure: the worklet wrapper only wires `port`.
 */
export class CaptureCore {
  readonly #frame = new Float32Array(FRAME_SAMPLES);
  #fill = 0;
  readonly #bg: BackgroundModel;
  readonly #claps: ClapDetector;
  #capture = false;
  #clapsOn = true;

  constructor(
    sampleRate: number,
    private readonly post: (m: WorkletOut, transfer?: Transferable[]) => void,
  ) {
    this.#bg = new BackgroundModel({ frameMs: (FRAME_SAMPLES * 1000) / sampleRate });
    this.#claps = new ClapDetector({ sampleRate });
  }

  control(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const m = raw as Record<string, unknown>;
    if (typeof m.capture === 'boolean') this.#capture = m.capture;
    if (typeof m.claps === 'boolean') this.#clapsOn = m.claps;
    if (typeof m.playback === 'boolean') this.#claps.setPlaybackActive(m.playback);
    if (typeof m.clapSensitivity === 'number' && Number.isFinite(m.clapSensitivity)) this.#claps.setSensitivity(m.clapSensitivity);
    if (typeof m.triple === 'boolean') this.#claps.setTriple(m.triple);
  }

  process(ch: Float32Array): void {
    if (this.#clapsOn) {
      const clap = this.#claps.process(ch);
      if (clap) this.post(clap.claps === 3 ? { t: 'clap', peakDb: clap.peakDb, claps: 3 } : { t: 'clap', peakDb: clap.peakDb });
    }
    for (let i = 0; i < ch.length; i++) {
      this.#frame[this.#fill++] = ch[i]!;
      if (this.#fill === FRAME_SAMPLES) this.#flush();
    }
  }

  #flush(): void {
    this.#fill = 0;
    const levelDb = toDb(rms(this.#frame));
    const above = this.#bg.update(levelDb);
    // no separate mic-level post: nothing shows one (final fix wave M4); the frame carries its level to the page
    const copy = this.#frame.slice();
    this.post({ t: 'frame', samples: copy, levelDb, above, captured: this.#capture }, [copy.buffer]);
  }
}
