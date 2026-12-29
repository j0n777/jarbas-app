import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DownloadError } from '../../src/main/voice/downloader';
import { VISION_MODELS, type VisionModelSpec, downloadVisionModel, isPinnedSha, loadVisionRuntime, readVerifiedModel } from '../../src/main/vision/models';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-vision-'));
  dirs.push(d);
  return d;
};
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const payload = Buffer.from('not really a model, just bytes for the hash check');
const spec = (over: Partial<VisionModelSpec> = {}): VisionModelSpec => ({
  id: 'face',
  file: 'm.tflite',
  url: 'https://storage.googleapis.com/mediapipe-models/face_detector/x/m.tflite',
  bytes: payload.byteLength,
  sha256: sha(payload),
  ...over,
});
const respond = (body: Buffer, init: ResponseInit = {}) => async () => new Response(new Uint8Array(body), { status: 200, headers: { 'content-length': String(body.byteLength) }, ...init });

describe('the pinned models', () => {
  it('both pins are real SHA-256s with sizes, from Google official storage, float16/latest', () => {
    expect(VISION_MODELS.map((m) => m.id)).toEqual(['face', 'gesture']);
    for (const m of VISION_MODELS) {
      expect(isPinnedSha(m.sha256)).toBe(true);
      expect(m.bytes).toBeGreaterThan(100_000);
      expect(m.url.startsWith('https://storage.googleapis.com/mediapipe-models/')).toBe(true);
    }
  });
});

describe('download: fails closed', () => {
  it('no pin (null): refuses before any request', async () => {
    const fetch = vi.fn();
    await expect(downloadVisionModel(spec({ sha256: null }), { fetch, dir: tmp() })).rejects.toMatchObject({ code: 'unverified' });
    await expect(downloadVisionModel(spec({ sha256: 'abc' }), { fetch, dir: tmp() })).rejects.toMatchObject({ code: 'unverified' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a wrong hash: refused, nothing left in the folder', async () => {
    const dir = tmp();
    await expect(downloadVisionModel(spec({ sha256: sha(Buffer.from('other')) }), { fetch: respond(payload), dir })).rejects.toMatchObject({ code: 'hash' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('a wrong size (announced, or streamed past it): refused', async () => {
    const dir = tmp();
    await expect(downloadVisionModel(spec({ bytes: payload.byteLength + 1 }), { fetch: respond(payload), dir })).rejects.toMatchObject({ code: 'size' });
    const longer = Buffer.concat([payload, Buffer.from('x')]);
    await expect(downloadVisionModel(spec(), { fetch: async () => new Response(new Uint8Array(longer), { status: 200 }), dir })).rejects.toMatchObject({ code: 'size' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('only the Google storage host over https, and no redirect', async () => {
    const fetch = vi.fn(respond(payload));
    for (const url of ['http://storage.googleapis.com/mediapipe-models/m', 'https://evil.example/mediapipe-models/m', 'https://storage.googleapis.com/other-bucket/m', 'https://storage.googleapis.com:444/mediapipe-models/m']) {
      await expect(downloadVisionModel(spec({ url }), { fetch, dir: tmp() })).rejects.toBeInstanceOf(DownloadError);
    }
    expect(fetch).not.toHaveBeenCalled();
    await expect(downloadVisionModel(spec(), { fetch: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }), dir: tmp() })).rejects.toMatchObject({ code: 'redirects' });
  });

  it('the right bytes: written under the final name, verified on read, progress reported', async () => {
    const dir = tmp();
    const seen: number[] = [];
    await downloadVisionModel(spec(), { fetch: respond(payload), dir, onProgress: (r) => void seen.push(r) });
    expect(fs.readdirSync(dir)).toEqual(['m.tflite']);
    expect(seen.at(-1)).toBe(payload.byteLength);
    expect(await readVerifiedModel(dir, spec())).toBeInstanceOf(Uint8Array);
  });
});

describe('reading a stored model verifies it every time', () => {
  it('missing, tampered, and unpinned files are never returned', async () => {
    const dir = tmp();
    expect(await readVerifiedModel(dir, spec())).toBe('missing');
    fs.writeFileSync(path.join(dir, 'm.tflite'), 'tampered');
    expect(await readVerifiedModel(dir, spec())).toBe('mismatch');
    fs.writeFileSync(path.join(dir, 'm.tflite'), payload);
    expect(await readVerifiedModel(dir, spec({ sha256: null }))).toBe('missing');
  });
});

describe('the WASM runtime is checked against its pins', () => {
  it('the installed @mediapipe/tasks-vision 1.3.0 matches', async () => {
    const r = await loadVisionRuntime();
    expect(r).toBeDefined();
    expect(r!.wasm.byteLength).toBeGreaterThan(1_000_000);
    expect(r!.loader.byteLength).toBeGreaterThan(10_000);
  });

  it('a file that does not match its pin is never used', async () => {
    const dir = tmp();
    const f = path.join(dir, 'x');
    fs.writeFileSync(f, 'evil');
    expect(await loadVisionRuntime(() => f)).toBeUndefined();
    expect(await loadVisionRuntime(() => path.join(dir, 'missing'))).toBeUndefined();
  });
});
