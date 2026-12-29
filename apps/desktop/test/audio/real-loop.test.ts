import fs from 'node:fs';
import path from 'node:path';
import { PhraseSegmenter } from '@jarbas/voice';
import * as ort from 'onnxruntime-web';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CaptureCore } from '../../src/audio/capture-core';
import type { MakeTensor, ModelRunner, TensorLike } from '../../src/audio/model-runner';
import { AudioPipeline } from '../../src/audio/pipeline';
import { SileroVad } from '../../src/audio/vad-model';
import { WakeWordPipeline } from '../../src/audio/wake';
import { VOICE_MODEL_PINS } from '../../src/main/voice/models';
import type { AudioToMain } from '../../src/shared/audio-ipc';

/**
 * Fix voz-real — regression over a REAL acoustic-loop recording (test/fixtures/voice/real): a synthetic voice
 * (ElevenLabs, 4.8 s, only the test phrase) played through the speakers and captured by the microphone (FIFINE K658, ffmpeg dshow, 16 kHz mono), so
 * the level, the room and the speaker colour are the real ones. The pure parts of the hidden window (worklet stage,
 * Silero, the wake word, the pre-roll) and the turn segmenter run over them; main is simulated: the turn opens a few
 * frames after the wake (capture on), and the PCM it receives goes through PhraseSegmenter like the controller does.
 */
const repoRoot = path.resolve(__dirname, '../../../..');
const resources = path.join(repoRoot, 'apps', 'desktop', 'resources', 'voice');
const fixtures = path.join(repoRoot, 'apps', 'desktop', 'test', 'fixtures', 'voice', 'real');

function readWav(file: string): Float32Array {
  const b = fs.readFileSync(file);
  let off = 12;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'data') {
      const n = Math.min(size, b.length - off - 8) >> 1;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = b.readInt16LE(off + 8 + i * 2) / 32768;
      return out;
    }
    off += 8 + size + (size % 2);
  }
  throw new Error(`${file}: no data chunk`);
}

const sessions: ort.InferenceSession[] = [];
async function runner(file: string): Promise<ModelRunner> {
  const s = await ort.InferenceSession.create(fs.readFileSync(file), { executionProviders: ['wasm'] });
  sessions.push(s);
  return { inputNames: s.inputNames, outputNames: s.outputNames, run: (f) => s.run(f as Record<string, ort.Tensor>) as Promise<Record<string, TensorLike>> };
}
const tensor: MakeTensor = (type, data, dims) => new ort.Tensor(type, data, dims);

let vad: ModelRunner;
let wake: WakeWordPipeline;
beforeAll(async () => {
  ort.env.wasm.numThreads = 1;
  vad = await runner(path.join(resources, VOICE_MODEL_PINS.vad.file));
  wake = new WakeWordPipeline({
    mel: await runner(path.join(resources, VOICE_MODEL_PINS.mel.file)),
    embedding: await runner(path.join(resources, VOICE_MODEL_PINS.embedding.file)),
    classifier: await runner(path.join(resources, VOICE_MODEL_PINS.wake.file)),
    tensor,
  });
});
afterAll(async () => {
  for (const s of sessions) await s.release();
});

interface LoopResult {
  wakeAtMs: number | undefined;
  preFrames: number;
  /** File time (ms) of the first PCM sample main received. */
  pcmFromMs: number;
  phrase: { startMs: number; endMs: number; reason: string } | undefined;
  voicedMs: number;
  /** Frames Silero scored as speech in the whole file, and how many of them the old energy gate would have zeroed. */
  speechFrames: number;
  gatedSpeechFrames: number;
  /** The same turn's voiced ms had the old energy gate zeroed the frames under the floor (the root cause's "before"). */
  voicedMsGated: number;
}

/** The recording through the hidden window and the turn segmenter; main opens the turn `openDelayFrames` after the wake. */
async function loop(name: string, openDelayFrames = 3): Promise<LoopResult> {
  const audio = readWav(path.join(fixtures, name));
  const sent: AudioToMain[] = [];
  let frameNo = 0;
  let wakeAt: number | undefined;
  let openAt: number | undefined;
  let speechFrames = 0;
  let gatedSpeechFrames = 0;
  const p = new AudioPipeline({
    send: (m) => {
      sent.push(m);
      if (m.type === 'wake' && wakeAt === undefined) {
        wakeAt = frameNo;
        openAt = frameNo + openDelayFrames;
      }
    },
    toWorklet: (m) => core.control(m),
    outputDb: () => -120,
  });
  // the old contract's gate, recorded per frame (the worklet still computes `above`)
  const above: boolean[] = [];
  const core = new CaptureCore(16_000, (m) => {
    if (m.t === 'frame') above.push(m.above);
    p.onWorklet(m);
  });
  wake.reset();
  const sileroVad = new SileroVad(vad, tensor);
  const probs: number[] = [];
  p.setModels({ prob: async (f) => { const v = await sileroVad.prob(f); probs.push(v); return v; }, reset: () => sileroVad.reset() }, wake);
  const cfg = { type: 'config', capture: false, muted: false, wakeWord: true, claps: false, wakeSensitivity: 0.5, clapSensitivity: 0.5, inputDeviceId: null, outputDeviceId: null, source: 'inject', epoch: 0 } as const;
  p.configure(cfg);
  for (let i = 0; i + 128 <= audio.length; i += 128) {
    core.process(audio.subarray(i, i + 128));
    if ((i / 128) % 4 === 3) {
      await p.idle(); // one 512-sample frame at a time: frameNo is the frame just analysed
      frameNo++;
      if (openAt !== undefined && frameNo === openAt) p.configure({ ...cfg, capture: true });
    }
  }
  await p.idle();
  probs.forEach((v, i) => {
    if (v >= 0.5) {
      speechFrames++;
      if (!above[i]) gatedSpeechFrames++;
    }
  });
  const pcm = sent.filter((m): m is Extract<AudioToMain, { type: 'pcm' }> => m.type === 'pcm');
  const preFrames = pcm.filter((m) => m.pre).length;
  const firstPcmFrame = openAt === undefined ? 0 : openAt - preFrames;
  const seg = new PhraseSegmenter();
  let phrase: LoopResult['phrase'];
  const gated = new PhraseSegmenter();
  pcm.forEach((m, i) => {
    const frame = firstPcmFrame + i;
    gated.push(above[frame] ? m.prob : 0, 512, m.pre === true);
  });
  for (const m of pcm) {
    const ev = seg.push(m.prob, 512, m.pre === true);
    if (ev?.kind === 'phrase') phrase = { startMs: ((firstPcmFrame * 512 + ev.start) / 16), endMs: (firstPcmFrame * 512 + ev.end) / 16, reason: ev.reason };
    if (ev && ev.kind !== 'voice') break;
  }
  return {
    wakeAtMs: wakeAt === undefined ? undefined : wakeAt * 32,
    preFrames,
    pcmFromMs: firstPcmFrame * 32,
    phrase,
    voicedMs: (seg.voicedSamples / 16_000) * 1000,
    speechFrames,
    gatedSpeechFrames,
    voicedMsGated: (gated.voicedSamples / 16_000) * 1000,
  };
}

describe('fix voz-real: real acoustic-loop recordings through the hidden window and the turn segmenter', () => {
  it('"Ei Jarbas, quantas sessões estão rodando agora?" (ElevenLabs lu, from the speaker): wakes by word, the turn gets the pre-roll from the wake word on, the phrase is the whole command', async () => {
    // the recording (ffmpeg silencedetect −45 dB): "Ei Jarbas" 1.42–1.87 s, the command 2.14–3.17 s
    const r = await loop('eleven-lu-ei-jarbas-quantas-sessoes.wav');
    expect(r.wakeAtMs).toBeDefined();
    expect(r.preFrames).toBeGreaterThan(10);
    // main got the audio from before the wake word (nothing of the command is lost to the turn opening late)
    expect(r.pcmFromMs).toBeLessThanOrEqual(1420);
    // the wake word alone (ended before the hand-over) did not open the phrase; the command did, and all of it is in it
    expect(r.phrase?.reason).toBe('silence');
    expect(r.phrase!.startMs).toBeGreaterThanOrEqual(1900);
    expect(r.phrase!.startMs).toBeLessThanOrEqual(2200);
    expect(r.phrase!.endMs).toBeGreaterThanOrEqual(3150);
    // voiceMs ≈ the command's speech (~1.0 s), more than the old energy gate let through
    expect(r.voicedMs).toBeGreaterThanOrEqual(900);
    expect(r.voicedMs).toBeGreaterThan(r.voicedMsGated);
  }, 60_000);

  it('the old energy gate (floor + 9 dB) would zero over a tenth of the frames Silero calls speech (14 % on this recording)', async () => {
    const r = await loop('eleven-lu-ei-jarbas-quantas-sessoes.wav');
    expect(r.speechFrames).toBeGreaterThan(40);
    expect(r.gatedSpeechFrames / r.speechFrames).toBeGreaterThanOrEqual(0.1);
  }, 60_000);
});
