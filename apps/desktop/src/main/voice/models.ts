import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { MainToAudio } from '../../shared/audio-ipc';

/**
 * The trained "Jarbas" classifier (Task 12, tools/wakeword; 3 151 103 bytes, threshold 0.95). The wake stage turns on
 * only when this file verifies (with the two openWakeWord feature models); null would keep it off (claps only).
 */
export const WAKE_MODEL_SHA256: string | null = '6d8df55d550f15d960f79fc110f7428e08534851d12460d3d81b46e3fe574eec';

export interface ModelPin {
  file: string;
  sha256: string | null;
}
export const VOICE_MODEL_PINS = {
  vad: { file: 'silero_vad.onnx', sha256: '1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3' },
  mel: { file: 'melspectrogram.onnx', sha256: 'ba2b0e0f8b7b875369a2c89cb13360ff53bac436f2895cced9f479fa65eb176f' },
  embedding: { file: 'embedding_model.onnx', sha256: '70d164290c1d095d1d4ee149bc5e00543250a7316b59f31d056cff7bd3075c1f' },
  wake: { file: 'jarbas.onnx', sha256: WAKE_MODEL_SHA256 },
  /** onnxruntime-web 1.30.0's runtime (14 239 897 bytes), read from node_modules (`ortWasmPath()`), not from `dir`. */
  ortWasm: { file: 'ort-wasm-simd-threaded.wasm', sha256: '3398c10d07d229bd91b364548e130e0e51a8e5704b88c7c083ebbeb78842dee2' },
} as const satisfies Record<'vad' | 'mel' | 'embedding' | 'wake' | 'ortWasm', ModelPin>;
type Pins = Record<keyof typeof VOICE_MODEL_PINS, ModelPin>;

export const voiceResourcesDir = (repoRoot: string): string => path.join(repoRoot, 'apps', 'desktop', 'resources', 'voice');

/** `<dataDir>/voice/wake/` (Plan 3B.1): the user's model, its results, the training log and the trainer's --out folders. */
export const wakeDirOf = (dataDir: string): string => path.join(dataDir, 'voice', 'wake');
export const userWakeFile = (dataDir: string): string => path.join(wakeDirOf(dataDir), 'jarbas-user.onnx');
/** The user's wake model and the SHA-256 pinned in voice-settings.json. */
export interface UserWake {
  file: string;
  sha256: string;
}

/** onnxruntime-web's WASM binary (from the lockfile's package), handed to the window as bytes: it fetches nothing. */
export function ortWasmPath(): string {
  return createRequire(import.meta.url).resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm');
}

/** A pinned file's bytes, or why there are none: no pin / no file ('missing'), or a hash that does not match. */
type Pinned = Uint8Array | 'missing' | 'mismatch';

async function readPinned(dir: string, pin: ModelPin): Promise<Pinned> {
  if (pin.sha256 === null) return 'missing';
  let data: Buffer;
  try {
    data = await fs.promises.readFile(path.join(dir, pin.file));
  } catch {
    return 'missing';
  }
  return createHash('sha256').update(data).digest('hex') === pin.sha256 ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : 'mismatch';
}

const bytesOf = (p: Pinned): Uint8Array | undefined => (p instanceof Uint8Array ? p : undefined);

export interface AudioModels {
  msg: Extract<MainToAudio, { type: 'models' }>;
  wake: boolean;
  /** A wake-word file (jarbas.onnx or a feature model) is present but its hash does not match: audited, shown as error. */
  wakeMismatch: boolean;
  /** Plan 3B.1: the user's model was asked for and did not verify (missing or another hash): the repository's went instead. */
  userInvalid: boolean;
  /** Plan 3B.1: the wake model sent is the user's. */
  user: boolean;
}

/**
 * The VAD and the ORT WASM runtime are required (missing or mismatched: throws); the wake word needs its pin, its file and the two openWakeWord
 * feature models, all matching — otherwise it is simply off (`wake: false`, nothing of it is sent; claps still work).
 * Plan 3B.1: with `user`, the user's model replaces jarbas.onnx when its bytes match the pin stored in
 * voice-settings.json; when they do not (or the file is gone) the repository's model goes instead and `userInvalid` says
 * so (notice `wake_user_invalid`). The bytes hashed are the bytes sent (one read).
 */
export async function loadAudioModels(dir: string, ortWasm: string, pins: Pins = VOICE_MODEL_PINS, user?: UserWake): Promise<AudioModels> {
  const vad = bytesOf(await readPinned(dir, pins.vad));
  if (!vad) throw new Error('modelo do VAD ausente ou adulterado');
  // the WASM runtime is code the window executes: same rule as the models (a mismatch never leaves main)
  const wasm = bytesOf(await readPinned(path.dirname(ortWasm), { file: path.basename(ortWasm), sha256: pins.ortWasm.sha256 }));
  if (!wasm) throw new Error('runtime WASM do onnxruntime-web ausente ou adulterado');
  const userBytes = user ? bytesOf(await readPinned(path.dirname(user.file), { file: path.basename(user.file), sha256: user.sha256 })) : undefined;
  const userInvalid = user !== undefined && userBytes === undefined;
  const parts = await Promise.all([userBytes ? Promise.resolve<Pinned>(userBytes) : readPinned(dir, pins.wake), readPinned(dir, pins.mel), readPinned(dir, pins.embedding)]);
  const wakeMismatch = parts.some((p) => p === 'mismatch');
  const [wake, mel, embedding] = parts.map(bytesOf);
  const msg: Extract<MainToAudio, { type: 'models' }> = { type: 'models', ortWasm: wasm, vad };
  if (wake && mel && embedding) return { msg: { ...msg, mel, embedding, wake }, wake: true, wakeMismatch: false, userInvalid, user: userBytes !== undefined };
  return { msg, wake: false, wakeMismatch, userInvalid, user: false };
}
