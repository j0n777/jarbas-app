import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DownloadError, type FetchLike } from '../voice/downloader';

/**
 * The two MediaPipe models, from Google's official storage (https://developers.google.com/edge/mediapipe/solutions/vision/gesture_recognizer
 * and .../face_detector). Not in git: downloaded after the user turns the camera on (the click is the consent), checked
 * against the size and SHA-256 pinned here (read 2026-12-04 from the official URLs, float16/latest), and only then used.
 * `sha256: null` = no pin: the download refuses (fails closed) and the file is never used.
 */
export interface VisionModelSpec {
  id: 'face' | 'gesture';
  file: string;
  url: string;
  bytes: number;
  sha256: string | null;
}

export const VISION_MODELS: readonly VisionModelSpec[] = [
  {
    id: 'face',
    file: 'blaze_face_short_range.tflite',
    url: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/latest/blaze_face_short_range.tflite',
    bytes: 229_746,
    sha256: 'b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f',
  },
  {
    id: 'gesture',
    file: 'gesture_recognizer.task',
    url: 'https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/latest/gesture_recognizer.task',
    bytes: 8_373_440,
    sha256: '97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482',
  },
];

/** The only host (and path prefix) a model may come from; no redirect is followed. */
export const VISION_MODEL_HOST = 'storage.googleapis.com';
export const VISION_MODEL_PATH_PREFIX = '/mediapipe-models/';

/** @mediapipe/tasks-vision 1.3.0's WASM runtime and its loader script, read from node_modules and checked like the models. */
export const VISION_RUNTIME_PINS = {
  wasm: { spec: '@mediapipe/tasks-vision/vision_wasm_internal.wasm', sha256: 'c17c385bfc0000852dacf350f92c19a0e4bc353c2e17d96a866259bc9f68fe8e' },
  loader: { spec: '@mediapipe/tasks-vision/vision_wasm_internal.js', sha256: '63ccda62678e13d5070d638e067406717c299a6e72936979d7c6efc4ae9c272d' },
} as const;

export const isPinnedSha = (s: string | null): s is string => s !== null && /^[0-9a-f]{64}$/.test(s);

export const visionDirOf = (userDataDir: string): string => path.join(userDataDir, 'vision');

const sha256Of = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** The model's bytes when the file is there AND matches its pin; 'missing' (no pin, no file) or 'mismatch' otherwise. */
export async function readVerifiedModel(dir: string, spec: VisionModelSpec): Promise<Uint8Array | 'missing' | 'mismatch'> {
  if (!isPinnedSha(spec.sha256)) return 'missing';
  let data: Buffer;
  try {
    data = await fs.promises.readFile(path.join(dir, spec.file));
  } catch {
    return 'missing';
  }
  if (data.byteLength !== spec.bytes || sha256Of(data) !== spec.sha256) return 'mismatch';
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export function checkModelUrl(spec: VisionModelSpec): URL {
  let u: URL;
  try {
    u = new URL(spec.url);
  } catch {
    throw new DownloadError('host');
  }
  if (u.protocol !== 'https:') throw new DownloadError('scheme');
  if (u.username || u.password || u.port !== '' || u.hostname !== VISION_MODEL_HOST || !u.pathname.startsWith(VISION_MODEL_PATH_PREFIX)) throw new DownloadError('host');
  return u;
}

export interface VisionDownloadOptions {
  fetch: FetchLike;
  dir: string;
  signal?: AbortSignal;
  onProgress?(received: number, total: number): void;
}

/**
 * Downloads one model into `dir`: https, the storage host only, no redirect, exactly `bytes` long, SHA-256 equal to the
 * pin, written to a `.part` file and renamed in only after both checks. No pin (null) refuses before any request.
 */
export async function downloadVisionModel(spec: VisionModelSpec, o: VisionDownloadOptions): Promise<void> {
  if (!isPinnedSha(spec.sha256)) throw new DownloadError('unverified');
  if (o.signal?.aborted) throw new DownloadError('aborted');
  const url = checkModelUrl(spec);
  await fs.promises.mkdir(o.dir, { recursive: true }).catch(() => {
    throw new DownloadError('io');
  });
  const part = path.join(o.dir, `${spec.file}.${randomBytes(6).toString('hex')}.part`);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    let res: Response;
    try {
      res = await o.fetch(url.href, { redirect: 'manual', ...(o.signal ? { signal: o.signal } : {}) });
    } catch {
      throw new DownloadError(o.signal?.aborted ? 'aborted' : 'status');
    }
    if (res.type === 'opaqueredirect' || res.redirected === true || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      throw new DownloadError('redirects');
    }
    if (!res.ok || !res.body) throw new DownloadError('status');
    const announced = res.headers.get('content-length');
    if (announced !== null && Number(announced) !== spec.bytes) throw new DownloadError('size');
    const hash = createHash('sha256');
    const out = await fs.promises.open(part, 'w');
    let received = 0;
    try {
      reader = res.body.getReader();
      for (;;) {
        if (o.signal?.aborted) throw new DownloadError('aborted');
        const chunk = await reader.read();
        if (chunk.done) break;
        received += chunk.value.byteLength;
        if (received > spec.bytes) throw new DownloadError('size');
        hash.update(chunk.value);
        await out.write(chunk.value);
        o.onProgress?.(received, spec.bytes);
      }
    } finally {
      await out.close();
    }
    if (received !== spec.bytes) throw new DownloadError('size');
    if (hash.digest('hex') !== spec.sha256) throw new DownloadError('hash');
    await fs.promises.rename(part, path.join(o.dir, spec.file));
  } catch (e) {
    await (reader ? reader.cancel() : undefined)?.catch(() => {});
    if (e instanceof DownloadError) throw e;
    throw new DownloadError(o.signal?.aborted ? 'aborted' : 'io');
  } finally {
    await fs.promises.rm(part, { force: true }).catch(() => {});
  }
}

/** The WASM and its loader as read from the installed package, or undefined when a pin does not match (never used then). */
export async function loadVisionRuntime(resolve: (spec: string) => string = (s) => createRequire(import.meta.url).resolve(s)): Promise<{ wasm: Uint8Array; loader: Uint8Array } | undefined> {
  try {
    const read = async (pin: { spec: string; sha256: string }): Promise<Uint8Array | undefined> => {
      const data = await fs.promises.readFile(resolve(pin.spec));
      return sha256Of(data) === pin.sha256 ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : undefined;
    };
    const wasm = await read(VISION_RUNTIME_PINS.wasm);
    const loader = await read(VISION_RUNTIME_PINS.loader);
    return wasm && loader ? { wasm, loader } : undefined;
  } catch {
    return undefined;
  }
}
