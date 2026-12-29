import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VoiceItemSpec } from '@jarbas/voice';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DownloadError, type FetchLike, downloadItem, sweepTmp } from '../../src/main/voice/downloader';
import { treeDigest } from '../../src/main/voice/engines';
import { extractArchive } from '../../src/main/voice/extract';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-dl-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let voiceDir: string;
beforeEach(() => {
  voiceDir = fs.mkdtempSync(path.join(root, 'v-'));
});
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const BODY = new TextEncoder().encode('modelo de teste '.repeat(1000));
const spec = (over: Partial<VoiceItemSpec> = {}): VoiceItemSpec => ({
  id: 'ggml-test',
  engine: 'whisper',
  role: 'model',
  label: 't',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/abc/ggml-test.bin',
  bytes: BODY.length,
  sha256: sha(BODY),
  kind: 'file',
  dest: 'models/ggml-test.bin',
  ...over,
});
/** A scripted server: url → response factory; records every url asked. */
function server(routes: Record<string, () => Response | Promise<Response>>) {
  const asked: { url: string; redirect: string; keys: string[] }[] = [];
  const fetch: FetchLike = async (url, init) => {
    asked.push({ url, redirect: init.redirect, keys: Object.keys(init).sort() });
    const r = routes[url];
    return r ? r() : new Response('not found', { status: 404 });
  };
  return { fetch, asked };
}
const ok = (body: Uint8Array = BODY, headers: Record<string, string> = {}) => () => new Response(new Uint8Array(body), { status: 200, headers });
const redirect = (to: string, status = 302) => () => new Response(null, { status, headers: { location: to } });
const left = () => (fs.existsSync(path.join(voiceDir, 'tmp')) ? fs.readdirSync(path.join(voiceDir, 'tmp')) : []);
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof DownloadError ? e.code : `other: ${String(e)}`;
  }
  return 'resolved';
};
const dest = () => path.join(voiceDir, 'models/ggml-test.bin');

describe('downloader (spec §6: https, table hosts, temp → hash → move, never automatic)', () => {
  it('downloads, verifies and moves a file; the temp dir ends empty; never follows redirects by itself', async () => {
    const s = server({ [spec().url]: ok() });
    const progress: [number, number][] = [];
    await downloadItem(spec(), { fetch: s.fetch, voiceDir, onProgress: (r, t) => progress.push([r, t]) });
    expect(fs.readFileSync(dest())).toEqual(Buffer.from(BODY));
    expect(left()).toEqual([]);
    expect(progress.at(-1)).toEqual([BODY.length, BODY.length]);
    for (let i = 1; i < progress.length; i++) expect(progress[i]![0]).toBeGreaterThan(progress[i - 1]![0]);
    expect(s.asked.every((a) => a.redirect === 'manual')).toBe(true);
    // nothing but redirect/signal is ever passed (no credentials, no headers)
    expect(s.asked[0]!.keys.every((k) => k === 'redirect' || k === 'signal')).toBe(true);
  });

  it('follows ONE redirect to an observed CDN host (absolute, or relative on huggingface.co)', async () => {
    const cdn = 'https://us.aws.cdn.hf.co/xet-bridge-us/abc?sig=1';
    const s = server({ [spec().url]: redirect(cdn), [cdn]: ok() });
    await downloadItem(spec(), { fetch: s.fetch, voiceDir });
    expect(s.asked.map((a) => a.url)).toEqual([spec().url, cdn]);

    const cache = 'https://huggingface.co/api/resolve-cache/models/x?etag=1';
    const s2 = server({ [spec().url]: redirect('/api/resolve-cache/models/x?etag=1', 307), [cache]: ok() });
    await downloadItem(spec(), { fetch: s2.fetch, voiceDir });
    expect(s2.asked.map((a) => a.url)).toEqual([spec().url, cache]);

    const gh = 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/x.bin';
    const asset = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sp=r';
    const s3 = server({ [gh]: redirect(asset), [asset]: ok() });
    await downloadItem(spec({ url: gh }), { fetch: s3.fetch, voiceDir });
    expect(s3.asked.map((a) => a.url)).toEqual([gh, asset]);
  });

  it('refuses a redirect to a host outside the observed list', async () => {
    for (const to of ['https://evil.example.com/ggml.bin', 'https://cas-bridge.xethub.hf.co/x', 'https://x.us.aws.cdn.hf.co/x', 'https://github.com/x']) {
      const s = server({ [spec().url]: redirect(to), [to]: ok() });
      expect(await code(downloadItem(spec(), { fetch: s.fetch, voiceDir })), to).toBe('host');
      expect(s.asked).toHaveLength(1);
    }
    expect(fs.existsSync(dest())).toBe(false);
    expect(left()).toEqual([]);
  });

  it('refuses http (first URL or a redirect), a look-alike host, credentials and odd ports', async () => {
    expect(await code(downloadItem(spec({ url: 'http://huggingface.co/x' }), { fetch: server({}).fetch, voiceDir }))).toBe('scheme');
    expect(await code(downloadItem(spec({ url: 'https://huggingface.co.evil.net/x' }), { fetch: server({}).fetch, voiceDir }))).toBe('host');
    expect(await code(downloadItem(spec({ url: 'https://u:p@huggingface.co/x' }), { fetch: server({}).fetch, voiceDir }))).toBe('host');
    expect(await code(downloadItem(spec({ url: 'https://huggingface.co:8443/x' }), { fetch: server({}).fetch, voiceDir }))).toBe('host');
    expect(await code(downloadItem(spec({ url: 'https://us.aws.cdn.hf.co/x' }), { fetch: server({}).fetch, voiceDir }))).toBe('host');
    const s = server({ [spec().url]: redirect('http://us.aws.cdn.hf.co/x') });
    expect(await code(downloadItem(spec(), { fetch: s.fetch, voiceDir }))).toBe('scheme');
  });

  it('a second redirect is refused, even to an allowed host', async () => {
    const hop = 'https://us.aws.cdn.hf.co/a';
    const s = server({ [spec().url]: redirect(hop), [hop]: redirect('https://us.aws.cdn.hf.co/b'), 'https://us.aws.cdn.hf.co/b': ok() });
    expect(await code(downloadItem(spec(), { fetch: s.fetch, voiceDir }))).toBe('redirects');
    expect(s.asked).toHaveLength(2);
  });

  it('a 3xx without a location, or one that is not a redirect, is a status error', async () => {
    expect(await code(downloadItem(spec(), { fetch: server({ [spec().url]: () => new Response(null, { status: 302 }) }).fetch, voiceDir }))).toBe('status');
    expect(await code(downloadItem(spec(), { fetch: server({ [spec().url]: () => new Response(null, { status: 304 }) }).fetch, voiceDir }))).toBe('status');
  });

  it('deletes a tampered download (hash mismatch) and never moves it', async () => {
    const evil = new TextEncoder().encode('X'.repeat(BODY.length));
    const s = server({ [spec().url]: ok(evil) });
    expect(await code(downloadItem(spec(), { fetch: s.fetch, voiceDir }))).toBe('hash');
    expect(fs.existsSync(dest())).toBe(false);
    expect(left()).toEqual([]);
  });

  it('a failed re-download leaves the verified copy alone', async () => {
    await downloadItem(spec(), { fetch: server({ [spec().url]: ok() }).fetch, voiceDir });
    expect(await code(downloadItem(spec(), { fetch: server({ [spec().url]: ok(new Uint8Array(BODY.length)) }).fetch, voiceDir }))).toBe('hash');
    expect(fs.readFileSync(dest())).toEqual(Buffer.from(BODY));
  });

  it('stops at the announced size (a longer body, a different content-length, a short body)', async () => {
    const longer = new Uint8Array(BODY.length + 10);
    expect(await code(downloadItem(spec(), { fetch: server({ [spec().url]: ok(longer) }).fetch, voiceDir }))).toBe('size');
    expect(await code(downloadItem(spec(), { fetch: server({ [spec().url]: ok(BODY, { 'content-length': String(BODY.length * 10) }) }).fetch, voiceDir }))).toBe('size');
    expect(await code(downloadItem(spec(), { fetch: server({ [spec().url]: ok(BODY, { 'content-length': String(BODY.length - 1) }) }).fetch, voiceDir }))).toBe('size');
    expect(await code(downloadItem(spec(), { fetch: server({ [spec().url]: ok(BODY.slice(0, 10)) }).fetch, voiceDir }))).toBe('size');
    expect(fs.existsSync(dest())).toBe(false);
    expect(left()).toEqual([]);
  });

  it('a non-2xx answer or a network failure is an error', async () => {
    expect(await code(downloadItem(spec(), { fetch: server({ [spec().url]: () => new Response('x', { status: 500 }) }).fetch, voiceDir }))).toBe('status');
    const broken: FetchLike = async () => {
      throw new TypeError('network');
    };
    expect(await code(downloadItem(spec(), { fetch: broken, voiceDir }))).toBe('status');
  });

  it('a body that breaks midway leaves no partial file', async () => {
    const s = server({
      [spec().url]: () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(BODY.slice(0, 100));
              c.error(new Error('reset'));
            },
          }),
          { status: 200 },
        ),
    });
    expect(await code(downloadItem(spec(), { fetch: s.fetch, voiceDir }))).toBe('status');
    expect(fs.existsSync(dest())).toBe(false);
    expect(left()).toEqual([]);
  });

  it('cancellation removes the temp file', async () => {
    const ac = new AbortController();
    const s = server({
      [spec().url]: () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(BODY.slice(0, 100));
              ac.abort();
            },
          }),
          { status: 200 },
        ),
    });
    expect(await code(downloadItem(spec(), { fetch: s.fetch, voiceDir, signal: ac.signal }))).toBe('aborted');
    expect(left()).toEqual([]);
  });

  it('downloads run one at a time; one cancelled while waiting never starts', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const order: string[] = [];
    const a = spec({ id: 'a', url: 'https://huggingface.co/a', dest: 'models/a.bin' });
    const b = spec({ id: 'b', url: 'https://huggingface.co/b', dest: 'models/b.bin' });
    const c = spec({ id: 'c', url: 'https://huggingface.co/c', dest: 'models/c.bin' });
    const s = server({
      [a.url]: async () => {
        order.push('a-start');
        await gate;
        order.push('a-end');
        return ok()();
      },
      [b.url]: () => {
        order.push('b-start');
        return ok()();
      },
      [c.url]: () => {
        order.push('c-start');
        return ok()();
      },
    });
    const ac = new AbortController();
    const pa = downloadItem(a, { fetch: s.fetch, voiceDir });
    const pc = code(downloadItem(c, { fetch: s.fetch, voiceDir, signal: ac.signal }));
    const pb = downloadItem(b, { fetch: s.fetch, voiceDir });
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(['a-start']);
    ac.abort();
    // rejects at once, while `a` is still running
    expect(await pc).toBe('aborted');
    expect(order).toEqual(['a-start']);
    release();
    await pa;
    await pb;
    expect(order).toEqual(['a-start', 'a-end', 'b-start']);
    // an already aborted signal never even queues
    const before = s.asked.length;
    expect(await code(downloadItem(c, { fetch: s.fetch, voiceDir, signal: AbortSignal.abort() }))).toBe('aborted');
    expect(s.asked.length).toBe(before);
  });

  it('a server that goes quiet (no response, or no byte) for the idle timeout is a status error', async () => {
    const hang = server({ [spec().url]: () => new Promise<Response>(() => {}) });
    expect(await code(downloadItem(spec(), { fetch: hang.fetch, voiceDir, idleMs: 100 }))).toBe('status');
    const stall = server({
      [spec().url]: () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(BODY.slice(0, 100));
            },
          }),
          { status: 200 },
        ),
    });
    expect(await code(downloadItem(spec(), { fetch: stall.fetch, voiceDir, idleMs: 100 }))).toBe('status');
    expect(fs.existsSync(dest())).toBe(false);
    expect(left()).toEqual([]);
  });

  it('leftovers in <voiceDir>/tmp are swept before a download (and by sweepTmp when idle)', async () => {
    fs.mkdirSync(path.join(voiceDir, 'tmp', 'old.part.x'), { recursive: true });
    fs.writeFileSync(path.join(voiceDir, 'tmp', 'stale.part'), 'x');
    await downloadItem(spec(), { fetch: server({ [spec().url]: ok() }).fetch, voiceDir });
    expect(left()).toEqual([]);
    fs.writeFileSync(path.join(voiceDir, 'tmp', 'stale.part'), 'x');
    await sweepTmp(voiceDir);
    expect(left()).toEqual([]);
    await sweepTmp(path.join(voiceDir, 'nothing-here'));
  });

  it('sweepTmp does nothing while a download is running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const s = server({
      [spec().url]: async () => {
        await gate;
        return ok()();
      },
    });
    const p = downloadItem(spec(), { fetch: s.fetch, voiceDir });
    await vi.waitFor(() => expect(s.asked).toHaveLength(1));
    fs.writeFileSync(path.join(voiceDir, 'tmp', 'other'), 'x');
    await sweepTmp(voiceDir);
    expect(left()).toContain('other');
    release();
    await p;
  });

  describe('atomic replacement of a verified copy', () => {
    const v2 = new TextEncoder().encode('modelo novo '.repeat(1300));
    const spec2 = () => spec({ bytes: v2.length, sha256: sha(v2) });
    const realRename = (a: string, b: string) => fs.promises.rename(a, b);

    it('the new copy replaces the old; the set-aside copy is deleted', async () => {
      await downloadItem(spec(), { fetch: server({ [spec().url]: ok() }).fetch, voiceDir });
      const calls: [string, string][] = [];
      await downloadItem(spec2(), {
        fetch: server({ [spec2().url]: ok(v2) }).fetch,
        voiceDir,
        rename: (a, b) => {
          calls.push([path.basename(a), path.basename(b)]);
          return realRename(a, b);
        },
      });
      expect(fs.readFileSync(dest())).toEqual(Buffer.from(v2));
      expect(calls).toHaveLength(2);
      expect(calls[0]![0]).toBe('ggml-test.bin');
      expect(calls[0]![1]).toMatch(/\.old$/);
      expect(calls[1]![1]).toBe('ggml-test.bin');
      expect(left()).toEqual([]);
    });

    it('when the swap fails, the old copy is put back and stays readable', async () => {
      await downloadItem(spec(), { fetch: server({ [spec().url]: ok() }).fetch, voiceDir });
      let n = 0;
      const err = await code(
        downloadItem(spec2(), {
          fetch: server({ [spec2().url]: ok(v2) }).fetch,
          voiceDir,
          rename: (a, b) => {
            n++;
            // the 2nd rename (new copy → dest) fails once with a non-retryable error
            if (n === 2) return Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }));
            return realRename(a, b);
          },
        }),
      );
      expect(err).toBe('io');
      expect(n).toBe(3);
      expect(fs.readFileSync(dest())).toEqual(Buffer.from(BODY));
      expect(left()).toEqual([]);
    });

    it('a busy file (EBUSY/EPERM/EACCES) is retried', async () => {
      await downloadItem(spec(), { fetch: server({ [spec().url]: ok() }).fetch, voiceDir });
      let n = 0;
      await downloadItem(spec2(), {
        fetch: server({ [spec2().url]: ok(v2) }).fetch,
        voiceDir,
        rename: (a, b) => {
          n++;
          if (n === 1) return Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));
          if (n === 3) return Promise.reject(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
          return realRename(a, b);
        },
      });
      expect(n).toBe(4);
      expect(fs.readFileSync(dest())).toEqual(Buffer.from(v2));
    });
  });

  it('a destination outside the voice dir is refused before any request', async () => {
    const s = server({ [spec().url]: ok() });
    expect(await code(downloadItem(spec({ dest: '../escape.bin' }), { fetch: s.fetch, voiceDir }))).toBe('io');
    expect(s.asked).toHaveLength(0);
  });

  describe('archives', () => {
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const pack = (kind: 'tgz' | 'zip') => {
      const src = fs.mkdtempSync(path.join(root, 'src-'));
      fs.mkdirSync(path.join(src, 'Release'));
      fs.writeFileSync(path.join(src, 'Release', 'whisper-cli.exe'), 'binário');
      fs.writeFileSync(path.join(src, 'Release', 'ggml.dll'), 'dll');
      const file = path.join(root, `a-${path.basename(src)}.${kind}`);
      const args = kind === 'tgz' ? ['-czf', file, '-C', src, 'Release'] : ['-a', '-cf', file, '-C', src, 'Release'];
      expect(spawnSync(tar, args).status).toBe(0);
      return { src, bytes: fs.readFileSync(file) };
    };

    for (const kind of ['tgz', 'zip'] as const) {
      it(`${kind}: extracted, its tree checked, and only then moved; an unpinned or wrong tree is refused`, async () => {
        const { src, bytes } = pack(kind);
        const tree = await treeDigest(src);
        const archive = spec({ id: 'whisper-cpu', role: 'whisper-cpu', url: `https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/x.${kind}`, kind, bytes: bytes.length, sha256: sha(bytes), dest: 'engines/whisper-cpu', exe: 'Release/whisper-cli.exe', treeSha256: tree });
        const s = server({ [archive.url]: ok(new Uint8Array(bytes)) });
        await downloadItem(archive, { fetch: s.fetch, voiceDir });
        expect(fs.readFileSync(path.join(voiceDir, 'engines/whisper-cpu/Release/whisper-cli.exe'), 'utf8')).toBe('binário');
        expect(await treeDigest(path.join(voiceDir, 'engines/whisper-cpu'))).toBe(tree);
        expect(left()).toEqual([]);
        expect(await code(downloadItem({ ...archive, treeSha256: undefined }, { fetch: s.fetch, voiceDir }))).toBe('unverified');
        expect(await code(downloadItem({ ...archive, treeSha256: '0'.repeat(64) }, { fetch: s.fetch, voiceDir }))).toBe('hash');
        expect(left()).toEqual([]);
        // the good copy stayed in place
        expect(fs.existsSync(path.join(voiceDir, 'engines/whisper-cpu/Release/whisper-cli.exe'))).toBe(true);
        // an unverified archive is refused before any request
        expect(s.asked).toHaveLength(2);
      });
    }

    it('the extraction runs in <voiceDir>/run/extract with the caller signal: a cancel during it aborts, nothing moves', async () => {
      const { src, bytes } = pack('tgz');
      const archive = spec({ id: 'whisper-cpu', role: 'whisper-cpu', url: 'https://github.com/x.tgz', kind: 'tgz', bytes: bytes.length, sha256: sha(bytes), dest: 'engines/whisper-cpu', exe: 'Release/whisper-cli.exe', treeSha256: await treeDigest(src) });
      const ac = new AbortController();
      let seen: { cwd?: string; signal?: AbortSignal } = {};
      const err = await code(
        downloadItem(archive, {
          fetch: server({ [archive.url]: ok(new Uint8Array(bytes)) }).fetch,
          voiceDir,
          signal: ac.signal,
          extract: async (a, k, into, o) => {
            seen = { ...(o?.cwd ? { cwd: o.cwd } : {}), ...(o?.signal ? { signal: o.signal } : {}) };
            ac.abort();
            await extractArchive(a, k, into, o); // tar sees the aborted signal: never runs
          },
        }),
      );
      expect(err).toBe('aborted');
      expect(seen.cwd).toBe(path.join(voiceDir, 'run', 'extract'));
      expect(seen.signal).toBe(ac.signal);
      expect(fs.existsSync(path.join(voiceDir, 'engines/whisper-cpu'))).toBe(false);
      expect(left()).toEqual([]);
    });

    it('an archive without its executable is refused', async () => {
      const { src, bytes } = pack('tgz');
      const archive = spec({ id: 'whisper-cpu', role: 'whisper-cpu', url: 'https://github.com/x.tgz', kind: 'tgz', bytes: bytes.length, sha256: sha(bytes), dest: 'engines/whisper-cpu', exe: 'Release/nope.exe', treeSha256: await treeDigest(src) });
      expect(await code(downloadItem(archive, { fetch: server({ [archive.url]: ok(new Uint8Array(bytes)) }).fetch, voiceDir }))).toBe('hash');
      expect(fs.existsSync(path.join(voiceDir, 'engines/whisper-cpu'))).toBe(false);
      expect(left()).toEqual([]);
    });
  });
});
