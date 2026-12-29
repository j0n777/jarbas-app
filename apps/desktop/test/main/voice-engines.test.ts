import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_VOICE_SETTINGS } from '@jarbas/protocol';
import { type VoiceItemSpec, isAllowedHost, isPinnedSha, itemsFor, treeDigestInput } from '@jarbas/voice';
import { afterAll, describe, expect, it } from 'vitest';
import { CUDA_CACHE_DIR, VOICE_ROOT_DIRS, VerifyCache, checkItem, engineStates, isRequired, resolveEngines, sha256File, treeDigest, voiceDirOf, voiceRootClean } from '../../src/main/voice/engines';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-eng-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const write = (rel: string, data: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), data);
};

describe('hash verification (spec §5: before every run)', () => {
  it('voiceDirOf', () => {
    expect(voiceDirOf(path.join('x', 'data'))).toBe(path.join('x', 'data', 'voice'));
  });

  it('sha256File and treeDigest (relative paths, sizes and per-file sha256)', async () => {
    write('f.bin', 'abc');
    expect(await sha256File(path.join(dir, 'f.bin'))).toBe(sha('abc'));
    write('t/Release/whisper-cli.exe', 'exe');
    write('t/Release/ggml.dll', 'dll!');
    expect(await treeDigest(path.join(dir, 't'))).toBe(
      sha(
        treeDigestInput([
          { path: 'Release/ggml.dll', kind: 'file', size: 4, sha256: sha('dll!') },
          { path: 'Release/whisper-cli.exe', kind: 'file', size: 3, sha256: sha('exe') },
        ]),
      ),
    );
  });

  it('treeDigest stops on an aborted signal', async () => {
    write('ab/x.txt', 'x');
    await expect(treeDigest(path.join(dir, 'ab'), AbortSignal.abort())).rejects.toThrow();
  });

  it('treeDigest is deterministic and independent of creation order; any change, rename or new file changes it', async () => {
    write('o1/b/2.txt', 'two');
    write('o1/a.txt', 'one');
    write('o1/c.txt', 'three');
    write('o2/c.txt', 'three');
    write('o2/a.txt', 'one');
    write('o2/b/2.txt', 'two');
    const d1 = await treeDigest(path.join(dir, 'o1'));
    expect(await treeDigest(path.join(dir, 'o1'))).toBe(d1);
    expect(await treeDigest(path.join(dir, 'o2'))).toBe(d1);
    write('o2/b/2.txt', 'twO');
    expect(await treeDigest(path.join(dir, 'o2'))).not.toBe(d1);
    write('o2/b/2.txt', 'two');
    fs.renameSync(path.join(dir, 'o2/c.txt'), path.join(dir, 'o2/d.txt'));
    expect(await treeDigest(path.join(dir, 'o2'))).not.toBe(d1);
    fs.renameSync(path.join(dir, 'o2/d.txt'), path.join(dir, 'o2/c.txt'));
    expect(await treeDigest(path.join(dir, 'o2'))).toBe(d1);
    write('o2/b/x.dll', '');
    expect(await treeDigest(path.join(dir, 'o2'))).not.toBe(d1);
  });

  it('checkItem: ready, missing, mismatch (tampered or wrong size), unverified (archive without a pinned tree)', async () => {
    write('models/ggml-x.bin', 'model');
    const file: VoiceItemSpec = { id: 'x', engine: 'whisper', role: 'model', label: 'x', url: 'https://huggingface.co/x', bytes: 5, sha256: sha('model'), kind: 'file', dest: 'models/ggml-x.bin' };
    expect(await checkItem(dir, file)).toBe('ready');
    expect(await checkItem(dir, { ...file, dest: 'models/none.bin' })).toBe('missing');
    expect(await checkItem(dir, { ...file, sha256: sha('other') })).toBe('mismatch');
    expect(await checkItem(dir, { ...file, bytes: 6 })).toBe('mismatch');
    write('t2/a.exe', 'exe');
    const tree = await treeDigest(path.join(dir, 't2'));
    const archive: VoiceItemSpec = { ...file, kind: 'zip', dest: 't2', exe: 'a.exe', treeSha256: tree };
    expect(await checkItem(dir, archive)).toBe('ready');
    expect(await checkItem(dir, { ...archive, treeSha256: undefined })).toBe('unverified');
    expect(await checkItem(dir, { ...archive, treeSha256: '<sha256: não fixado>' })).toBe('unverified');
    expect(await checkItem(dir, { ...archive, exe: 'b.exe' })).toBe('mismatch');
    write('t2/extra.dll', 'planted');
    expect(await checkItem(dir, archive)).toBe('mismatch');
    expect(await checkItem(dir, { ...archive, dest: 'none' })).toBe('missing');
    // a directory where a file belongs (or the reverse) is a mismatch
    expect(await checkItem(dir, { ...file, dest: 't2' })).toBe('mismatch');
    expect(await checkItem(dir, { ...archive, dest: 'models/ggml-x.bin' })).toBe('mismatch');
  });

  it('a destination outside the voice dir is never read', async () => {
    const out: VoiceItemSpec = { id: 'x', engine: 'whisper', role: 'model', label: 'x', url: 'https://huggingface.co/x', bytes: 3, sha256: sha('abc'), kind: 'file', dest: '../f.bin' };
    await expect(checkItem(path.join(dir, 'models'), out)).rejects.toThrow();
  });

  it('the cache re-hashes a file whose size or mtime changed', async () => {
    write('c.bin', 'one');
    const spec: VoiceItemSpec = { id: 'c', engine: 'whisper', role: 'model', label: 'c', url: 'https://huggingface.co/c', bytes: 3, sha256: sha('one'), kind: 'file', dest: 'c.bin' };
    const cache = new VerifyCache();
    expect(await checkItem(dir, spec, cache)).toBe('ready');
    fs.writeFileSync(path.join(dir, 'c.bin'), 'two');
    fs.utimesSync(path.join(dir, 'c.bin'), new Date(), new Date(Date.now() + 5000));
    expect(await checkItem(dir, spec, cache)).toBe('mismatch');
  });

  it('the cache never hides a file planted deep inside a verified tree', async () => {
    write('t3/Release/a.exe', 'exe');
    const tree = await treeDigest(path.join(dir, 't3'));
    const spec: VoiceItemSpec = { id: 't', engine: 'whisper', role: 'whisper-cpu', label: 't', url: 'https://github.com/t', bytes: 1, sha256: '0'.repeat(64), kind: 'zip', dest: 't3', exe: 'Release/a.exe', treeSha256: tree };
    const cache = new VerifyCache();
    expect(await checkItem(dir, spec, cache)).toBe('ready');
    const top = fs.statSync(path.join(dir, 't3'));
    const exe = fs.statSync(path.join(dir, 't3/Release/a.exe'));
    write('t3/Release/ggml.dll', 'planted');
    // even with the directory and exe times put back
    fs.utimesSync(path.join(dir, 't3'), top.atime, top.mtime);
    fs.utimesSync(path.join(dir, 't3/Release/a.exe'), exe.atime, exe.mtime);
    expect(await checkItem(dir, spec, cache)).toBe('mismatch');
  });
});

describe('engine states and required items', () => {
  const win = itemsFor('win32', 'x64');
  const checks = (ready: string[]) => Object.fromEntries(win.map((i) => [i.id, ready.includes(i.id) ? 'ready' : 'missing'])) as Record<string, 'ready' | 'missing'>;

  it('whisper is ready with one binary + tiny + the configured model; piper with the binary + the voice and its config', () => {
    expect(engineStates({ checks: checks(['whisper-cpu', 'ggml-tiny', 'ggml-small', 'piper', 'voice-faber', 'voice-faber-config']), settings: DEFAULT_VOICE_SETTINGS, downloading: new Set(), specs: win })).toEqual({ whisper: 'ready', piper: 'ready', kokoro: 'missing' });
    expect(engineStates({ checks: checks(['whisper-cuda', 'ggml-tiny', 'ggml-small']), settings: DEFAULT_VOICE_SETTINGS, downloading: new Set(), specs: win }).whisper).toBe('ready');
    expect(engineStates({ checks: checks(['whisper-cpu', 'ggml-tiny']), settings: DEFAULT_VOICE_SETTINGS, downloading: new Set(), specs: win }).whisper).toBe('missing');
    expect(engineStates({ checks: checks([]), settings: DEFAULT_VOICE_SETTINGS, downloading: new Set(['piper']), specs: win }).piper).toBe('downloading');
    expect(engineStates({ checks: { ...checks(['whisper-cpu', 'ggml-tiny']), 'ggml-small': 'mismatch' }, settings: DEFAULT_VOICE_SETTINGS, downloading: new Set(), specs: win }).whisper).toBe('error');
    // a tampered optional CUDA build is never ignored in silence
    expect(engineStates({ checks: { ...checks(['whisper-cpu', 'ggml-tiny', 'ggml-small']), 'whisper-cuda': 'mismatch' }, settings: DEFAULT_VOICE_SETTINGS, downloading: new Set(), specs: win }).whisper).toBe('error');
    expect(engineStates({ checks: { ...checks(['voice-faber', 'voice-faber-config']), piper: 'unverified' }, settings: DEFAULT_VOICE_SETTINGS, downloading: new Set(), specs: win }).piper).toBe('error');
  });

  it('required: one whisper build (CPU), tiny, the configured model, piper, the configured voice', () => {
    const req = win.filter((i) => isRequired(i, DEFAULT_VOICE_SETTINGS)).map((i) => i.id).sort();
    expect(req).toEqual(['ggml-small', 'ggml-tiny', 'piper', 'voice-faber', 'voice-faber-config', 'whisper-cpu']);
    expect(win.filter((i) => isRequired(i, { ...DEFAULT_VOICE_SETTINGS, whisperModel: 'medium' })).map((i) => i.id)).toContain('ggml-medium');
  });

  const KOKORO_IDS = ['kokoro-node', 'kokoro-addon', 'kokoro-espeak', 'kokoro-model', 'kokoro-voices', 'kokoro-tokens'];

  it('kokoro: optional as a whole; required (all six items) only when it is the selected speech engine; never ready on a partial set', () => {
    expect(win.filter((i) => i.engine === 'kokoro').map((i) => i.id).sort()).toEqual([...KOKORO_IDS].sort());
    expect(win.filter((i) => i.engine === 'kokoro').every((i) => i.role === 'kokoro' && !isRequired(i, DEFAULT_VOICE_SETTINGS))).toBe(true);
    const selected = { ...DEFAULT_VOICE_SETTINGS, speech: 'kokoro' as const };
    expect(win.filter((i) => i.engine === 'kokoro').every((i) => isRequired(i, selected))).toBe(true);
    const st = (ready: string[], settings: typeof selected | typeof DEFAULT_VOICE_SETTINGS = selected) => engineStates({ checks: checks(ready), settings, downloading: new Set(), specs: win }).kokoro;
    expect(st(KOKORO_IDS)).toBe('ready');
    expect(st(KOKORO_IDS, DEFAULT_VOICE_SETTINGS)).toBe('ready');
    expect(st([])).toBe('missing');
    expect(st(KOKORO_IDS.slice(1))).toBe('missing');
    expect(engineStates({ checks: checks(KOKORO_IDS), settings: selected, downloading: new Set(['kokoro-model']), specs: win }).kokoro).toBe('downloading');
    expect(engineStates({ checks: { ...checks(KOKORO_IDS), 'kokoro-voices': 'mismatch' }, settings: selected, downloading: new Set(), specs: win }).kokoro).toBe('error');
    // Kokoro never changes Piper's readiness
    expect(engineStates({ checks: checks(KOKORO_IDS), settings: selected, downloading: new Set(), specs: win }).piper).toBe('missing');
  });

  it('the Kokoro table items are pinned like every other (https, allowed host, SHA-256, size; archives with a tree digest)', () => {
    for (const i of win.filter((x) => x.engine === 'kokoro')) {
      expect(i.url.startsWith('https://')).toBe(true);
      expect(isAllowedHost(new URL(i.url).hostname, false)).toBe(true);
      expect(isPinnedSha(i.sha256)).toBe(true);
      expect(i.bytes).toBeGreaterThan(0);
      if (i.kind !== 'file') {
        expect(isPinnedSha(i.treeSha256)).toBe(true);
        expect(i.exe).toBeTruthy();
      }
    }
    // not bzip2: the Windows 10 system tar hangs on it
    expect(win.every((i) => (i.kind as string) !== 'tbz2')).toBe(true);
    expect(win.find((i) => i.id === 'kokoro-node')!.strip).toBe(1);
    expect(win.find((i) => i.id === 'kokoro-addon')!.strip).toBe(1);
  });

  it('resolveEngines: Kokoro is in the set only when all six items are ready and the worker script is known', async () => {
    const vd = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-kok-'));
    try {
      const mk = (rel: string, data: string) => {
        fs.mkdirSync(path.dirname(path.join(vd, rel)), { recursive: true });
        fs.writeFileSync(path.join(vd, rel), data);
      };
      mk('engines/kokoro-rt/sherpa-onnx-node/sherpa-onnx.js', 'js');
      mk('engines/kokoro-rt/sherpa-onnx-win-x64/sherpa-onnx.node', 'node');
      mk('engines/kokoro-espeak/espeakng_loader/espeak-ng-data/phontab', 'tab');
      mk('models/kokoro/model.onnx', 'model');
      mk('models/kokoro/voices.bin', 'voices');
      mk('models/kokoro/tokens.txt', 'tokens');
      const base = { label: 'x', url: 'https://github.com/x', engine: 'kokoro' as const, role: 'kokoro' as const, sha256: '0'.repeat(64), bytes: 1 };
      const arch = async (id: string, dest: string, exe: string) => ({ ...base, id, kind: 'zip' as const, dest, exe, treeSha256: await treeDigest(path.join(vd, dest)) });
      const file = (id: string, dest: string, data: string) => ({ ...base, id, kind: 'file' as const, dest, bytes: Buffer.byteLength(data), sha256: sha(data) });
      const specs: VoiceItemSpec[] = [
        await arch('kokoro-node', 'engines/kokoro-rt/sherpa-onnx-node', 'sherpa-onnx.js'),
        await arch('kokoro-addon', 'engines/kokoro-rt/sherpa-onnx-win-x64', 'sherpa-onnx.node'),
        await arch('kokoro-espeak', 'engines/kokoro-espeak', 'espeakng_loader/espeak-ng-data/phontab'),
        file('kokoro-model', 'models/kokoro/model.onnx', 'model'),
        file('kokoro-voices', 'models/kokoro/voices.bin', 'voices'),
        file('kokoro-tokens', 'models/kokoro/tokens.txt', 'tokens'),
      ];
      const worker = path.join(vd, 'kokoro-worker.mjs');
      const ok = await resolveEngines(vd, specs, undefined, { kokoroWorker: worker });
      expect(ok.errors).toEqual({});
      expect(ok.set.kokoro).toEqual({
        command: process.execPath,
        argsPrefix: [
          worker,
          '--rt',
          path.join(vd, 'engines/kokoro-rt'),
          '--addon',
          path.join(vd, 'engines/kokoro-rt/sherpa-onnx-win-x64/sherpa-onnx.node'),
          '--model',
          path.join(vd, 'models/kokoro/model.onnx'),
          '--voices',
          path.join(vd, 'models/kokoro/voices.bin'),
          '--tokens',
          path.join(vd, 'models/kokoro/tokens.txt'),
          '--espeak-data',
          path.join(vd, 'engines/kokoro-espeak/espeakng_loader/espeak-ng-data'),
        ],
        extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
      });
      // no worker script (a build without it): never offered
      expect((await resolveEngines(vd, specs)).set.kokoro).toBeUndefined();
      // a tampered model file: not in the set, the engine reports verify_failed
      mk('models/kokoro/model.onnx', 'tampered');
      const bad = await resolveEngines(vd, specs, undefined, { kokoroWorker: worker });
      expect(bad.set.kokoro).toBeUndefined();
      expect(bad.errors.kokoro).toBe('verify_failed');
      // a file planted in an extracted archive is caught by the tree digest
      mk('models/kokoro/model.onnx', 'model');
      mk('engines/kokoro-rt/sherpa-onnx-win-x64/onnxruntime.dll', 'planted');
      expect((await resolveEngines(vd, specs, undefined, { kokoroWorker: worker })).errors.kokoro).toBe('verify_failed');
    } finally {
      fs.rmSync(vd, { recursive: true, force: true });
    }
  });

  it('resolveEngines: CUDA first when both builds are ready; models and voices by name; a tampered item is verify_failed and left out', async () => {
    const vd = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-res-'));
    try {
      const mk = (rel: string, data: string) => {
        fs.mkdirSync(path.dirname(path.join(vd, rel)), { recursive: true });
        fs.writeFileSync(path.join(vd, rel), data);
      };
      mk('engines/cpu/w.exe', 'cpu');
      mk('engines/gpu/w.exe', 'gpu');
      mk('models/ggml-tiny.bin', 'tiny');
      mk('voices/v.onnx', 'voice');
      mk('voices/v.onnx.json', '{}');
      const base = { label: 'x', url: 'https://github.com/x', kind: 'file' as const };
      const specs: VoiceItemSpec[] = [
        { ...base, id: 'whisper-cpu', engine: 'whisper', role: 'whisper-cpu', kind: 'zip', dest: 'engines/cpu', exe: 'w.exe', bytes: 1, sha256: '0'.repeat(64), treeSha256: await treeDigest(path.join(vd, 'engines/cpu')) },
        { ...base, id: 'whisper-cuda', engine: 'whisper', role: 'whisper-cuda', kind: 'zip', dest: 'engines/gpu', exe: 'w.exe', bytes: 1, sha256: '0'.repeat(64), treeSha256: await treeDigest(path.join(vd, 'engines/gpu')) },
        { ...base, id: 'ggml-tiny', engine: 'whisper', role: 'model', dest: 'models/ggml-tiny.bin', bytes: 4, sha256: sha('tiny'), model: 'tiny' },
        { ...base, id: 'voice-faber', engine: 'piper', role: 'voice', dest: 'voices/v.onnx', bytes: 5, sha256: sha('voice'), voice: 'pt_BR-faber-medium', sampleRate: 22_050 },
        { ...base, id: 'voice-faber-config', engine: 'piper', role: 'voice-config', dest: 'voices/v.onnx.json', bytes: 2, sha256: sha('{}'), voice: 'pt_BR-faber-medium' },
      ];
      const { set, checks: c, errors } = await resolveEngines(vd, specs);
      expect(c['whisper-cuda']).toBe('ready');
      expect(errors).toEqual({});
      expect(set.whisper.map((w) => w.variant)).toEqual(['cuda', 'cpu']);
      expect(set.whisper[0]!.command).toBe(path.join(vd, 'engines/gpu', 'w.exe'));
      // fix voz-real: the CUDA build keeps its JIT-compiled kernels in <voice>/cache/cuda (the sanitized child env has no
      // APPDATA: without this every call recompiled the PTX — 15–25 s per transcription on a GTX 1080 instead of ~1 s)
      expect(set.whisper[0]!.extraEnv).toEqual({ CUDA_CACHE_PATH: path.join(vd, 'cache', 'cuda') });
      expect(fs.statSync(path.join(vd, 'cache', 'cuda')).isDirectory()).toBe(true);
      expect(set.whisper[1]!.extraEnv).toEqual({});
      expect(CUDA_CACHE_DIR).toEqual(['cache', 'cuda']);
      expect(set.models.tiny).toBe(path.join(vd, 'models/ggml-tiny.bin'));
      expect(set.voices['pt_BR-faber-medium']).toEqual({ model: path.join(vd, 'voices/v.onnx'), sampleRate: 22_050 });
      expect(set.piper).toBeUndefined();

      // tamper with the CUDA build: it never runs, the engine reports verify_failed
      mk('engines/gpu/ggml-cuda.dll', 'planted');
      const again = await resolveEngines(vd, specs);
      expect(again.checks['whisper-cuda']).toBe('mismatch');
      expect(again.errors).toEqual({ whisper: 'verify_failed' });
      expect(again.set.whisper.map((w) => w.variant)).toEqual(['cpu']);
      fs.rmSync(path.join(vd, 'engines/gpu/ggml-cuda.dll'));

      // the known root entries (+ status.json) are fine
      fs.mkdirSync(path.join(vd, 'tmp'));
      fs.mkdirSync(path.join(vd, 'run'));
      mk('status.json', '{}');
      expect(VOICE_ROOT_DIRS).toContain('cache');
      expect(await voiceRootClean(vd)).toBe(true);
      expect((await resolveEngines(vd, specs)).errors).toEqual({});

      // a DLL planted in the voice root (Windows DLL search order): both engines fail, nothing runs
      mk('nvcuda.dll', 'planted');
      expect(await voiceRootClean(vd)).toBe(false);
      const dirty = await resolveEngines(vd, specs);
      expect(dirty.errors).toEqual({ whisper: 'verify_failed', piper: 'verify_failed' });
      expect(Object.values(dirty.checks).every((c) => c === 'mismatch')).toBe(true);
      expect(dirty.set).toEqual({ whisper: [], models: {}, voices: {} });
      expect(engineStates({ checks: dirty.checks, settings: DEFAULT_VOICE_SETTINGS, downloading: new Set(), specs })).toEqual({ whisper: 'error', piper: 'error', kokoro: 'missing' });
      fs.rmSync(path.join(vd, 'nvcuda.dll'));

      // a known name of the wrong kind is unknown too
      fs.rmSync(path.join(vd, 'tmp'), { recursive: true });
      mk('tmp', 'a file where a directory belongs');
      expect((await resolveEngines(vd, specs)).errors).toEqual({ whisper: 'verify_failed', piper: 'verify_failed' });
      fs.rmSync(path.join(vd, 'tmp'));
      fs.mkdirSync(path.join(vd, 'status.json.d'));
      expect(await voiceRootClean(vd)).toBe(false);
      fs.rmSync(path.join(vd, 'status.json.d'), { recursive: true });
      expect(await voiceRootClean(vd)).toBe(true);
      expect(await voiceRootClean(path.join(vd, 'not-created-yet'))).toBe(true);
    } finally {
      fs.rmSync(vd, { recursive: true, force: true });
    }
  });
});

describe('Plan 3B.1: the wake folder in the voice root', () => {
  it('voiceRootClean accepts the wake folder (a wake file is still refused)', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-wake-'));
    try {
      const vd = path.join(base, 'a');
      fs.mkdirSync(path.join(vd, 'wake'), { recursive: true });
      fs.mkdirSync(path.join(vd, 'engines'));
      expect(await voiceRootClean(vd)).toBe(true);
      const vf = path.join(base, 'b');
      fs.mkdirSync(vf);
      fs.writeFileSync(path.join(vf, 'wake'), 'x');
      expect(await voiceRootClean(vf)).toBe(false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
