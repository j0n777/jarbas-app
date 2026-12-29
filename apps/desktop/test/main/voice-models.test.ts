import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as ort from 'onnxruntime-web';
import { afterAll, describe, expect, it } from 'vitest';
import type { TensorLike } from '../../src/audio/model-runner';
import { SileroVad } from '../../src/audio/vad-model';
import { VOICE_MODEL_PINS, WAKE_MODEL_SHA256, loadAudioModels, ortWasmPath, userWakeFile, voiceResourcesDir, wakeDirOf } from '../../src/main/voice/models';

const repoRoot = path.resolve(__dirname, '../../../..');
const repoResources = path.resolve(__dirname, '../../resources/voice');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-models-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

describe('models handed to the hidden window (hash-checked, from the repo)', () => {
  it('the committed models match their pins', () => {
    expect(voiceResourcesDir(repoRoot)).toBe(repoResources);
    for (const key of ['vad', 'mel', 'embedding'] as const) {
      const pin = VOICE_MODEL_PINS[key];
      expect(sha(fs.readFileSync(path.join(repoResources, pin.file)))).toBe(pin.sha256);
    }
    expect(VOICE_MODEL_PINS.wake.file).toBe('jarbas.onnx');
    // the installed onnxruntime-web@1.30.0 runtime matches its pin
    expect(path.basename(ortWasmPath())).toBe(VOICE_MODEL_PINS.ortWasm.file);
    expect(sha(fs.readFileSync(ortWasmPath()))).toBe(VOICE_MODEL_PINS.ortWasm.sha256);
  });

  it('the wake word stays disabled while its pin is unset or its file is missing or tampered', async () => {
    const dir = path.join(tmp, 'r');
    fs.mkdirSync(dir);
    for (const f of ['vad', 'mel', 'embedding', 'wake'] as const) fs.writeFileSync(path.join(dir, `${f}.onnx`), f);
    fs.writeFileSync(path.join(dir, 'ort.wasm'), 'wasm');
    const pins = {
      vad: { file: 'vad.onnx', sha256: sha('vad') },
      mel: { file: 'mel.onnx', sha256: sha('mel') },
      embedding: { file: 'embedding.onnx', sha256: sha('embedding') },
      wake: { file: 'wake.onnx', sha256: null as string | null },
      ortWasm: { file: 'ort.wasm', sha256: sha('wasm') },
    };
    const off = await loadAudioModels(dir, path.join(dir, 'ort.wasm'), pins);
    expect(off.wake).toBe(false);
    expect(off.msg.wake).toBeUndefined();
    expect(off.msg.mel).toBeUndefined();
    expect(off.msg.embedding).toBeUndefined();
    expect(Buffer.from(off.msg.vad).toString()).toBe('vad');
    expect(Buffer.from(off.msg.ortWasm).toString()).toBe('wasm');
    const on = await loadAudioModels(dir, path.join(dir, 'ort.wasm'), { ...pins, wake: { file: 'wake.onnx', sha256: sha('wake') } });
    expect(on.wake).toBe(true);
    expect(Buffer.from(on.msg.wake!).toString()).toBe('wake');
    expect(Buffer.from(on.msg.mel!).toString()).toBe('mel');
    const tampered = await loadAudioModels(dir, path.join(dir, 'ort.wasm'), { ...pins, wake: { file: 'wake.onnx', sha256: sha('other') } });
    expect(tampered.wake).toBe(false);
    expect(tampered.msg.wake).toBeUndefined();
    // a present file whose hash does not match is reported (audited, shown as error); a missing one or no pin is not
    expect(tampered.wakeMismatch).toBe(true);
    expect(off.wakeMismatch).toBe(false);
    expect(on.wakeMismatch).toBe(false);
    const missing = await loadAudioModels(dir, path.join(dir, 'ort.wasm'), { ...pins, wake: { file: 'none.onnx', sha256: sha('wake') } });
    expect(missing.wake).toBe(false);
    expect(missing.msg.wake).toBeUndefined();
    expect(missing.wakeMismatch).toBe(false);
    const badMel = await loadAudioModels(dir, path.join(dir, 'ort.wasm'), { ...pins, wake: { file: 'wake.onnx', sha256: sha('wake') }, mel: { file: 'mel.onnx', sha256: sha('x') } });
    expect(badMel.wake).toBe(false);
    expect(badMel.msg.wake).toBeUndefined();
    expect(badMel.wakeMismatch).toBe(true);
    await expect(loadAudioModels(dir, path.join(dir, 'ort.wasm'), { ...pins, vad: { file: 'vad.onnx', sha256: sha('x') } })).rejects.toThrow(/VAD/);
    await expect(loadAudioModels(dir, path.join(dir, 'ort.wasm'), { ...pins, vad: { file: 'none.onnx', sha256: sha('vad') } })).rejects.toThrow(/VAD/);
    // the WASM runtime is pinned too: tampered or missing never reaches the window
    await expect(loadAudioModels(dir, path.join(dir, 'ort.wasm'), { ...pins, ortWasm: { file: 'ort.wasm', sha256: sha('other') } })).rejects.toThrow(/WASM/);
    await expect(loadAudioModels(dir, path.join(dir, 'none.wasm'), pins)).rejects.toThrow(/WASM/);
  });

  it('with the real models and no jarbas.onnx (Task 12 not done), the wake stage is off even with a pin', async () => {
    const dir = path.join(tmp, 'real');
    fs.mkdirSync(dir);
    for (const key of ['vad', 'mel', 'embedding'] as const) fs.copyFileSync(path.join(repoResources, VOICE_MODEL_PINS[key].file), path.join(dir, VOICE_MODEL_PINS[key].file));
    const r = await loadAudioModels(dir, ortWasmPath(), { ...VOICE_MODEL_PINS, wake: { file: 'jarbas.onnx', sha256: sha('a trained model') } });
    expect(r.wake).toBe(false);
    expect(r.msg.wake).toBeUndefined();
    expect(r.msg.mel).toBeUndefined();
    expect(sha(Buffer.from(r.msg.vad))).toBe(VOICE_MODEL_PINS.vad.sha256);
  });

  it('the shipped pin is the trained jarbas.onnx: it verifies, so the wake stage is on with all three wake models', async () => {
    expect(WAKE_MODEL_SHA256).toBe('6d8df55d550f15d960f79fc110f7428e08534851d12460d3d81b46e3fe574eec');
    expect(sha(fs.readFileSync(path.join(repoResources, 'jarbas.onnx')))).toBe(WAKE_MODEL_SHA256);
    const r = await loadAudioModels(repoResources, ortWasmPath());
    expect(r.wake).toBe(true);
    expect(sha(Buffer.from(r.msg.wake!))).toBe(WAKE_MODEL_SHA256);
    expect(sha(Buffer.from(r.msg.mel!))).toBe(VOICE_MODEL_PINS.mel.sha256);
    expect(sha(Buffer.from(r.msg.embedding!))).toBe(VOICE_MODEL_PINS.embedding.sha256);
  });

  it('a jarbas.onnx that does not match the pin keeps the wake stage off', async () => {
    const dir = path.join(tmp, 'tampered');
    fs.mkdirSync(dir);
    for (const key of ['vad', 'mel', 'embedding'] as const) fs.copyFileSync(path.join(repoResources, VOICE_MODEL_PINS[key].file), path.join(dir, VOICE_MODEL_PINS[key].file));
    const bytes = fs.readFileSync(path.join(repoResources, 'jarbas.onnx'));
    bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 1, bytes.length - 1);
    fs.writeFileSync(path.join(dir, 'jarbas.onnx'), bytes);
    const r = await loadAudioModels(dir, ortWasmPath());
    expect(r.wake).toBe(false);
    expect(r.msg.wake).toBeUndefined();
    expect(r.wakeMismatch).toBe(true);
  });

  it('the real Silero model runs in onnxruntime-web (WASM, one thread): silence is not speech', async () => {
    ort.env.wasm.numThreads = 1;
    expect(fs.existsSync(ortWasmPath())).toBe(true);
    const session = await ort.InferenceSession.create(fs.readFileSync(path.join(repoResources, VOICE_MODEL_PINS.vad.file)), { executionProviders: ['wasm'] });
    const vad = new SileroVad(
      { inputNames: session.inputNames, outputNames: session.outputNames, run: (f) => session.run(f as Record<string, ort.Tensor>) as Promise<Record<string, TensorLike>> },
      (type, data, dims) => new ort.Tensor(type, data, dims),
    );
    const probs: number[] = [];
    for (let i = 0; i < 20; i++) probs.push(await vad.prob(new Float32Array(512)));
    expect(Math.max(...probs)).toBeLessThan(0.2);
    expect(probs.every((p) => p >= 0 && p <= 1)).toBe(true);
    await session.release();
  });

  it('the openWakeWord feature models load in onnxruntime-web and produce 32-bin mel frames and 96-d embeddings', async () => {
    ort.env.wasm.numThreads = 1;
    const mel = await ort.InferenceSession.create(fs.readFileSync(path.join(repoResources, VOICE_MODEL_PINS.mel.file)), { executionProviders: ['wasm'] });
    const melOut = await mel.run({ [mel.inputNames[0]!]: new ort.Tensor('float32', new Float32Array(480 + 1280), [1, 480 + 1280]) });
    const spec = melOut[mel.outputNames[0]!]!;
    expect(spec.dims.at(-1)).toBe(32);
    expect((spec.data as Float32Array).length).toBe(8 * 32);
    const emb = await ort.InferenceSession.create(fs.readFileSync(path.join(repoResources, VOICE_MODEL_PINS.embedding.file)), { executionProviders: ['wasm'] });
    const embOut = await emb.run({ [emb.inputNames[0]!]: new ort.Tensor('float32', new Float32Array(76 * 32).fill(1), [1, 76, 32, 1]) });
    expect((embOut[emb.outputNames[0]!]!.data as Float32Array).length).toBe(96);
    await mel.release();
    await emb.release();
  });
});

describe('Plan 3B.1: the user wake model', () => {
  it('wakeDirOf / userWakeFile', () => {
    expect(wakeDirOf(path.join('x', 'data'))).toBe(path.join('x', 'data', 'voice', 'wake'));
    expect(userWakeFile(path.join('x', 'data'))).toBe(path.join('x', 'data', 'voice', 'wake', 'jarbas-user.onnx'));
  });

  it('goes instead of jarbas.onnx when its pin matches; tampered or gone: the repository model, userInvalid', async () => {
    const dir = path.join(tmp, 'user-model');
    fs.mkdirSync(dir);
    for (const f of ['vad', 'mel', 'embedding', 'wake'] as const) fs.writeFileSync(path.join(dir, `${f}.onnx`), f);
    fs.writeFileSync(path.join(dir, 'ort.wasm'), 'wasm');
    const pins = {
      vad: { file: 'vad.onnx', sha256: sha('vad') },
      mel: { file: 'mel.onnx', sha256: sha('mel') },
      embedding: { file: 'embedding.onnx', sha256: sha('embedding') },
      wake: { file: 'wake.onnx', sha256: sha('wake') as string | null },
      ortWasm: { file: 'ort.wasm', sha256: sha('wasm') },
    };
    const ort = path.join(dir, 'ort.wasm');
    const userFile = path.join(tmp, 'user-data', 'voice', 'wake', 'jarbas-user.onnx');
    fs.mkdirSync(path.dirname(userFile), { recursive: true });
    fs.writeFileSync(userFile, 'minha voz');
    const user = { file: userFile, sha256: sha('minha voz') };
    const ok = await loadAudioModels(dir, ort, pins, user);
    expect(ok).toMatchObject({ wake: true, user: true, userInvalid: false });
    expect(Buffer.from(ok.msg.wake!).toString()).toBe('minha voz');
    fs.writeFileSync(userFile, 'adulterado');
    const bad = await loadAudioModels(dir, ort, pins, user);
    expect(bad).toMatchObject({ wake: true, user: false, userInvalid: true });
    expect(Buffer.from(bad.msg.wake!).toString()).toBe('wake');
    fs.rmSync(userFile);
    expect(await loadAudioModels(dir, ort, pins, user)).toMatchObject({ wake: true, user: false, userInvalid: true });
    expect(await loadAudioModels(dir, ort, pins)).toMatchObject({ wake: true, user: false, userInvalid: false });
    // a valid user model without the feature models: the wake stage stays off (nothing of it is sent)
    fs.writeFileSync(userFile, 'minha voz');
    fs.rmSync(path.join(dir, 'mel.onnx'));
    const noMel = await loadAudioModels(dir, ort, pins, user);
    expect(noMel).toMatchObject({ wake: false, user: false, userInvalid: false });
    expect(noMel.msg.wake).toBeUndefined();
    // the repository's pin never changes
    expect(VOICE_MODEL_PINS.wake.sha256).toBe(WAKE_MODEL_SHA256);
  });
});
