import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DownloadError, type DownloadSpec, type FetchLike, downloadItem } from '../../../src/main/voice/downloader';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-lm-dl-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(root, 'd-'));
});
const BODY = new TextEncoder().encode('gguf de teste '.repeat(100));
const spec = (url: string): DownloadSpec => ({ id: 'm', url, bytes: BODY.length, sha256: createHash('sha256').update(BODY).digest('hex'), kind: 'file', dest: 'models/m.gguf' });
const fetchOk: FetchLike = async () => new Response(new Uint8Array(BODY), { status: 200 });
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof DownloadError ? e.code : `other: ${String(e)}`;
  }
  return 'resolved';
};

describe('downloader URL policy (the local-model e2e fixture is the only caller that relaxes it)', () => {
  it('without a policy an http loopback URL is refused (voice behaviour unchanged)', async () => {
    expect(await code(downloadItem(spec('http://127.0.0.1:9999/m.gguf'), { fetch: fetchOk, voiceDir: dir }))).toBe('scheme');
  });
  it('allowHttpLoopback lets http://127.0.0.1:<port> through and the file is verified and moved as usual', async () => {
    await downloadItem(spec('http://127.0.0.1:9999/m.gguf'), { fetch: fetchOk, voiceDir: dir, policy: { allowHttpLoopback: true } });
    expect(fs.readFileSync(path.join(dir, 'models/m.gguf'))).toEqual(Buffer.from(BODY));
  });
  it('allowHttpLoopback does not open other hosts or plain http elsewhere', async () => {
    const p = { allowHttpLoopback: true };
    expect(await code(downloadItem(spec('http://example.com/m.gguf'), { fetch: fetchOk, voiceDir: dir, policy: p }))).toBe('scheme');
    expect(await code(downloadItem(spec('https://example.com/m.gguf'), { fetch: fetchOk, voiceDir: dir, policy: p }))).toBe('host');
    expect(await code(downloadItem(spec('http://localhost:9999/m.gguf'), { fetch: fetchOk, voiceDir: dir, policy: p }))).toBe('scheme');
  });
});
