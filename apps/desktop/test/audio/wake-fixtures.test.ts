import fs from 'node:fs';
import path from 'node:path';
import * as ort from 'onnxruntime-web';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MakeTensor, ModelRunner, TensorLike } from '../../src/audio/model-runner';
import { ConsecutiveTrigger, WAKE_CHUNK, WAKE_THRESHOLD, WakeWordPipeline } from '../../src/audio/wake';
import { VOICE_MODEL_PINS } from '../../src/main/voice/models';
import { CaptureCore } from '../../src/audio/capture-core';
import { noiseFloor } from '../../src/audio/inject';
import { AudioPipeline } from '../../src/audio/pipeline';
import { SileroVad } from '../../src/audio/vad-model';
import type { AudioToMain } from '../../src/shared/audio-ipc';

/**
 * TS ⇄ Python cross-check of the wake word (Task 12's executable spec, tools/wakeword/common.py): the app's
 * WakeWordPipeline in onnxruntime-web (one mel run per chunk, [1, 1760]) over the held-out fixture WAVs must give the
 * per-chunk scores verify.py recorded with Python onnxruntime, and the same triggers.
 */
const repoRoot = path.resolve(__dirname, '../../../..');
const resources = path.join(repoRoot, 'apps', 'desktop', 'resources', 'voice');
const fixtures = path.join(repoRoot, 'tools', 'wakeword', 'fixtures');
const TOLERANCE = 1e-3;

interface Expected {
  model_sha256: string;
  threshold: number;
  chunk: number;
  files: Record<string, { chunks: number; scores: number[]; triggers: number[] }>;
}
const expected = JSON.parse(fs.readFileSync(path.join(fixtures, 'expected-scores.json'), 'utf8')) as Expected;

/** 16 kHz mono PCM16 WAV → float32 in [-1, 1) the way verify.py reads it (x / 32768). */
function readWav(file: string): Float32Array {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`${file}: not a WAV`);
  let off = 12;
  let fmt: { channels: number; rate: number; bits: number } | undefined;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') fmt = { channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    if (id === 'data') {
      if (!fmt || fmt.channels !== 1 || fmt.rate !== 16_000 || fmt.bits !== 16) throw new Error(`${file}: expected 16 kHz mono PCM16`);
      const out = new Float32Array(size / 2);
      for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(body + i * 2) / 32768;
      return out;
    }
    off = body + size + (size % 2);
  }
  throw new Error(`${file}: no data chunk`);
}

const sessions: ort.InferenceSession[] = [];
async function runner(file: string): Promise<ModelRunner> {
  const s = await ort.InferenceSession.create(fs.readFileSync(path.join(resources, file)), { executionProviders: ['wasm'] });
  sessions.push(s);
  return { inputNames: s.inputNames, outputNames: s.outputNames, run: (f) => s.run(f as Record<string, ort.Tensor>) as Promise<Record<string, TensorLike>> };
}
const tensor: MakeTensor = (type, data, dims) => new ort.Tensor(type, data, dims);
let pipeline: WakeWordPipeline;

beforeAll(async () => {
  ort.env.wasm.numThreads = 1;
  pipeline = new WakeWordPipeline({
    mel: await runner(VOICE_MODEL_PINS.mel.file),
    embedding: await runner(VOICE_MODEL_PINS.embedding.file),
    classifier: await runner(VOICE_MODEL_PINS.wake.file),
    tensor,
  });
});
afterAll(async () => {
  for (const s of sessions) await s.release();
});

/** The app's trigger over a score stream: chunk indices where `wake {by: word}` would fire. */
function triggers(scores: number[]): number[] {
  const t = new ConsecutiveTrigger({ threshold: WAKE_THRESHOLD });
  return scores.flatMap((s, i) => (t.push(s) ? [i] : []));
}

describe('wake word: TypeScript pipeline (onnxruntime-web) vs Python reference (verify.py)', () => {
  it('the fixtures were recorded for the pinned model, threshold and chunk', () => {
    expect(expected.model_sha256).toBe(VOICE_MODEL_PINS.wake.sha256);
    expect(expected.threshold).toBe(WAKE_THRESHOLD);
    expect(expected.chunk).toBe(WAKE_CHUNK);
    expect(Object.keys(expected.files)).toHaveLength(6);
  });

  for (const [name, exp] of Object.entries(expected.files)) {
    it(`${name}: per-chunk scores within ${TOLERANCE} of Python, same triggers`, async () => {
      pipeline.reset();
      const scores = await pipeline.push(readWav(path.join(fixtures, name)));
      expect(scores).toHaveLength(exp.chunks);
      const first = scores.findIndex((s, i) => Math.abs(s - exp.scores[i]!) > TOLERANCE);
      // on a divergence, the message names the first chunk that differs
      expect(first === -1 ? 'match' : `chunk ${first}: ts ${scores[first]} vs python ${exp.scores[first]}`).toBe('match');
      expect(triggers(scores)).toEqual(exp.triggers);
    });
  }

  it('the margins: every positive clears the threshold on two consecutive chunks by a recorded amount', async () => {
    for (const name of ['jarbas-sample.wav', 'ei-jarbas-sample.wav', 'jarbas-edresson-sample.wav']) {
      pipeline.reset();
      const s = await pipeline.push(readWav(path.join(fixtures, name)));
      const pairMin = Math.max(...s.slice(1).map((v, i) => Math.min(v, s[i]!)));
      expect(pairMin, name).toBeGreaterThanOrEqual(WAKE_THRESHOLD); // ei-jarbas: ~0.965/0.973 — thin, so compared here
    }
  });

  it('the three "Jarbas" fixtures trigger; jacaré, barbas and the phrase do not', async () => {
    const fired: Record<string, boolean> = {};
    for (const name of Object.keys(expected.files)) {
      pipeline.reset();
      fired[name] = triggers(await pipeline.push(readWav(path.join(fixtures, name)))).length > 0;
    }
    expect(fired).toEqual({
      'jarbas-sample.wav': true,
      'ei-jarbas-sample.wav': true,
      'jarbas-edresson-sample.wav': true,
      'jacare-sample.wav': false,
      'barbas-sample.wav': false,
      'phrase-sample.wav': false,
    });
  });
});

describe('wake word in the app: worklet stage → Silero VAD gating → wake pipeline (AudioPipeline)', () => {
  /** A fixture as the hidden window hears it: −60 dBFS floor (seeded), 1.5 s before, the WAV mixed in, 1 s after. */
  async function through(name: string): Promise<{ wakes: AudioToMain[]; pcm: number }> {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
    const wav = readWav(path.join(fixtures, name));
    const audio = noiseFloor(24_000 + wav.length + 16_000, rnd);
    for (let i = 0; i < wav.length; i++) audio[24_000 + i] = audio[24_000 + i]! + wav[i]!;
    const sent: AudioToMain[] = [];
    const p = new AudioPipeline({ send: (m) => void sent.push(m), toWorklet: (m) => core.control(m), outputDb: () => -120 });
    const core = new CaptureCore(16_000, (m) => p.onWorklet(m));
    pipeline.reset();
    p.setModels(new SileroVad(vadRunner, tensor), pipeline);
    p.configure({ type: 'config', capture: false, muted: false, wakeWord: true, claps: false, wakeSensitivity: 0.5, clapSensitivity: 0.5, inputDeviceId: null, outputDeviceId: null, source: 'inject', epoch: 0 });
    for (let i = 0; i + 128 <= audio.length; i += 128) {
      core.process(audio.subarray(i, i + 128));
      if (i % (128 * 16) === 0) await p.idle(); // real-time pacing: the backlog bound is never hit
    }
    await p.idle();
    return { wakes: sent.filter((m) => m.type === 'wake'), pcm: sent.filter((m) => m.type === 'pcm').length };
  }
  let vadRunner: ModelRunner;
  beforeAll(async () => {
    vadRunner = await runner(VOICE_MODEL_PINS.vad.file);
  });

  it('the 3 "Jarbas" fixtures wake by word (post-roll after the VAD end included); no PCM ever leaves', async () => {
    for (const name of ['jarbas-sample.wav', 'ei-jarbas-sample.wav', 'jarbas-edresson-sample.wav']) {
      const r = await through(name);
      expect(r.wakes.map((w) => (w as { by: string }).by), name).toEqual(['word']);
      expect((r.wakes[0] as { peakDb: number }).peakDb, name).toBeGreaterThan(-40); // the word's loudness, not the tail's
      expect(r.pcm).toBe(0);
    }
  });

  it('jacaré, barbas and the phrase wake nothing', async () => {
    for (const name of ['jacare-sample.wav', 'barbas-sample.wav', 'phrase-sample.wav']) {
      const r = await through(name);
      expect(r.wakes, name).toEqual([]);
      expect(r.pcm).toBe(0);
    }
  });
});
