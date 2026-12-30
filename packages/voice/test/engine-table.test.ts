import { describe, expect, it } from 'vitest';
import { DOWNLOAD_HOSTS, REDIRECT_HOSTS, VOICE_ITEMS, isAllowedHost, isPinnedSha, itemsFor, treeDigestInput } from '../src/engine-table';

const all = Object.values(VOICE_ITEMS).flat();

describe('fixed engine table (spec §6)', () => {
  it('every item: https, a table host, a 64-hex sha256, a positive size, a safe id and destination', () => {
    for (const item of all) {
      const u = new URL(item.url);
      expect(u.protocol, item.id).toBe('https:');
      expect(DOWNLOAD_HOSTS, item.id).toContain(u.hostname);
      expect(isPinnedSha(item.sha256), item.id).toBe(true);
      expect(item.bytes).toBeGreaterThan(0);
      expect(Number.isSafeInteger(item.bytes)).toBe(true);
      expect(item.id).toMatch(/^[a-z0-9-]{1,40}$/);
      expect(item.dest.includes('..') || item.dest.startsWith('/') || item.dest.includes(':') || item.dest.includes('\\')).toBe(false);
      expect(item.url).not.toMatch(/latest/i);
      expect(u.search).toBe('');
      expect(u.username + u.password + u.port).toBe('');
      if (item.kind !== 'file') expect(item.exe, item.id).toBeTruthy();
    }
  });

  it('Windows x64: whisper CPU + CUDA 12, the four models, Piper and both PT-BR voices with their configs', () => {
    const ids = itemsFor('win32', 'x64').map((i) => i.id);
    expect(ids).toEqual(
      expect.arrayContaining(['whisper-cpu', 'whisper-cuda', 'ggml-tiny', 'ggml-base', 'ggml-small', 'ggml-medium', 'piper', 'voice-faber', 'voice-faber-config', 'voice-edresson', 'voice-edresson-config']),
    );
    expect(new Set(ids).size).toBe(ids.length);
    // the Windows archives' extracted trees are pinned (Step 9: measured from the real downloads)
    for (const item of itemsFor('win32', 'x64').filter((i) => i.kind !== 'file')) expect(isPinnedSha(item.treeSha256), item.id).toBe(true);
  });

  it('Linux and macOS archives carry no tree digest (ledger R6: unverified, never run there yet)', () => {
    for (const os of ['linux', 'darwin'] as const) for (const item of VOICE_ITEMS[os]) if (item.kind !== 'file') expect(item.treeSha256, item.id).toBeUndefined();
    for (const arch of ['arm64', 'x64']) for (const item of itemsFor('darwin', arch)) if (item.kind !== 'file') expect(item.treeSha256).toBeUndefined();
  });

  it('macOS has Piper but no whisper binary; unknown platforms get nothing', () => {
    expect(itemsFor('darwin', 'arm64').some((i) => i.role === 'whisper-cpu')).toBe(false);
    expect(itemsFor('darwin', 'arm64').find((i) => i.role === 'piper')?.url).toContain('macos_aarch64');
    expect(itemsFor('darwin', 'x64').find((i) => i.role === 'piper')?.url).toContain('macos_x64');
    expect(itemsFor('linux', 'arm64')).toEqual([]);
    expect(itemsFor('freebsd', 'x64')).toEqual([]);
    expect(itemsFor('win32', 'arm64')).toEqual([]);
  });

  it('TinyASR: the model, the VAD and the four builds, pinned to one commit, on every platform', () => {
    for (const [os, arch] of [['win32', 'x64'], ['linux', 'x64'], ['darwin', 'arm64']] as const) {
      const items = itemsFor(os, arch).filter((i) => i.engine === 'tinyasr');
      expect(items.map((i) => i.id)).toEqual(['tinyasr-model', 'tinyasr-vad', 'tinyasr-mt-relaxed', 'tinyasr-mt', 'tinyasr-st-relaxed', 'tinyasr-st']);
      for (const i of items) expect(i.url).toContain('/dkaraush/tinyasr/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/');
    }
  });

  it('voices carry their sample rates', () => {
    const w = itemsFor('win32', 'x64');
    expect(w.find((i) => i.id === 'voice-faber')).toMatchObject({ voice: 'pt_BR-faber-medium', sampleRate: 22_050 });
    expect(w.find((i) => i.id === 'voice-edresson')).toMatchObject({ voice: 'pt_BR-edresson-low', sampleRate: 16_000 });
  });

  it('hosts: the table hosts for the first request; for the single redirect only the exact CDN hosts observed', () => {
    expect(isAllowedHost('github.com', false)).toBe(true);
    expect(isAllowedHost('huggingface.co', false)).toBe(true);
    expect(isAllowedHost('GitHub.com', false)).toBe(true);
    expect(isAllowedHost('release-assets.githubusercontent.com', false)).toBe(false);
    expect(isAllowedHost('us.aws.cdn.hf.co', false)).toBe(false);
    expect(isAllowedHost('release-assets.githubusercontent.com', true)).toBe(true);
    expect(isAllowedHost('us.aws.cdn.hf.co', true)).toBe(true);
    // the small .onnx.json files redirect to /api/resolve-cache on huggingface.co itself
    expect(isAllowedHost('huggingface.co', true)).toBe(true);
    expect([...REDIRECT_HOSTS].sort()).toEqual(['huggingface.co', 'release-assets.githubusercontent.com', 'us.aws.cdn.hf.co']);
    // exact, never by suffix
    for (const evil of ['github.com', 'cas-bridge.xethub.hf.co', 'x.us.aws.cdn.hf.co', 'evil.release-assets.githubusercontent.com', 'github.com.evil.com', 'xgithub.com', 'hf.co.evil.net', 'evilhf.co', 'objects.githubusercontent.com.evil', 'us.aws.cdn.hf.co.', '']) {
      expect(isAllowedHost(evil, true), evil).toBe(false);
    }
  });

  it('the tree digest input is canonical: sorted by path, one line per entry with kind, size and sha256', () => {
    const a = treeDigestInput([
      { path: 'b/x.dll', kind: 'file', size: 20, sha256: '2'.repeat(64) },
      { path: 'a.exe', kind: 'file', size: 10, sha256: '1'.repeat(64) },
      { path: 'lib.so', kind: 'link', size: 7, sha256: '3'.repeat(64) },
    ]);
    expect(a).toBe(`file\ta.exe\t10\t${'1'.repeat(64)}\nfile\tb/x.dll\t20\t${'2'.repeat(64)}\nlink\tlib.so\t7\t${'3'.repeat(64)}\n`);
    const b = treeDigestInput([
      { path: 'lib.so', kind: 'link', size: 7, sha256: '3'.repeat(64) },
      { path: 'a.exe', kind: 'file', size: 10, sha256: '1'.repeat(64) },
      { path: 'b/x.dll', kind: 'file', size: 20, sha256: '2'.repeat(64) },
    ]);
    expect(b).toBe(a);
    expect(isPinnedSha('<sha256: preencher>')).toBe(false);
    expect(isPinnedSha(undefined)).toBe(false);
    expect(isPinnedSha('A'.repeat(64))).toBe(false);
  });

  it('the tree digest input refuses a path that could forge a line', () => {
    expect(() => treeDigestInput([{ path: 'a\tb', kind: 'file', size: 1, sha256: '1'.repeat(64) }])).toThrow();
    expect(() => treeDigestInput([{ path: 'a\nfile', kind: 'file', size: 1, sha256: '1'.repeat(64) }])).toThrow();
  });
});
