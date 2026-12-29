import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WHISPER_PROMPT, WHISPER_STDOUT_MAX, whisperTimeoutMs } from '@jarbas/voice';
import { afterAll, describe, expect, it } from 'vitest';
import type { EngineSet } from '../../src/main/voice/engines';
import { fakeEngineSet } from '../../src/main/voice/fake-gate';
import { type ProcSpec, type RunResult, liveChildCount, runDirOf } from '../../src/main/voice/runner';
import { WHISPER_FAST_FINAL, WHISPER_FAST_FINAL_MAX_MS, WhisperEngine, isCudaFailure, whisperArgs } from '../../src/main/voice/whisper';

const fixtures = path.resolve(__dirname, '../fixtures/voice');
const voiceDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-whisper-')), 'voice');
const cwd = runDirOf(voiceDir, 'whisper');
const markers = path.join(voiceDir, 'run');
fs.mkdirSync(markers, { recursive: true });
afterAll(() => fs.rmSync(path.dirname(voiceDir), { recursive: true, force: true, maxRetries: 5 }));
const say = (t: string) => fs.writeFileSync(path.join(markers, 'fake-transcript.txt'), t);
const pcm = () => new Int16Array(16_000).fill(500);

/** Every file under the voice dir (the audio must never be among them). */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out;
}

describe('whisper argv and timeout (spec §3/§7)', () => {
  it('fix voz-real: stdin WAV needs an output name (`-of out`) — whisper-cli v1.9.2 prints nothing for `-f -` alone', () => {
    for (const stage of ['partial', 'final'] as const) {
      const a = whisperArgs('m.bin', 4, stage);
      expect(a.slice(a.indexOf('-f'), a.indexOf('-f') + 4)).toEqual(['-f', '-', '-of', 'out']);
      expect(a.some((x) => /^-o(txt|vtt|srt|lrc|csv|j|jf|wts)$/.test(x))).toBe(false); // no output file is ever written
    }
  });

  it('final: -l pt, no translation, stdin WAV, the domain prompt; partial: no prompt', () => {
    expect(whisperArgs('m.bin', 4, 'final')).toEqual(['-m', 'm.bin', '-f', '-', '-of', 'out', '-l', 'pt', '-nt', '-np', '-t', '4', '--prompt', WHISPER_PROMPT]);
    expect(whisperArgs('m.bin', 4, 'partial')).toEqual(['-m', 'm.bin', '-f', '-', '-of', 'out', '-l', 'pt', '-nt', '-np', '-t', '4']);
    expect(whisperArgs('m.bin', 4, 'final')).not.toContain('-tr');
  });

  it('a command-length final decodes greedily without temperature fallback (-bs 1 -nf, whisper-cli v1.9.2); partials never', () => {
    expect(WHISPER_FAST_FINAL).toBe(true);
    expect(WHISPER_FAST_FINAL_MAX_MS).toBe(10_000);
    expect(whisperArgs('m.bin', 4, 'final', true)).toEqual(['-m', 'm.bin', '-f', '-', '-of', 'out', '-l', 'pt', '-nt', '-np', '-t', '4', '--prompt', WHISPER_PROMPT, '-bs', '1', '-nf']);
    expect(whisperArgs('m.bin', 4, 'final', false)).not.toContain('-bs');
    expect(whisperArgs('m.bin', 4, 'partial', true)).toEqual(['-m', 'm.bin', '-f', '-', '-of', 'out', '-l', 'pt', '-nt', '-np', '-t', '4']);
  });

  it("timeout: the controller's shared function — partials 3× the audio + 5 s, the final max(3× + 5 s, 20 s)", () => {
    expect(whisperTimeoutMs(16_000, 'partial')).toBe(8000);
    expect(whisperTimeoutMs(0, 'partial')).toBe(5000);
    expect(whisperTimeoutMs(16_000, 'final')).toBe(20_000);
    expect(whisperTimeoutMs(10 * 16_000, 'final')).toBe(35_000);
  });

  it('CUDA failures are recognised only by a CUDA/cuBLAS message or a load failure', () => {
    const r = (o: Partial<RunResult>): RunResult => ({ code: 1, stdout: '', stderr: '', timedOut: false, truncated: false, ...o });
    expect(isCudaFailure(r({ stderr: 'ggml_cuda_init: failed to initialize CUDA' }))).toBe(true);
    expect(isCudaFailure(r({ stderr: 'CUDA error: out of memory' }))).toBe(true);
    expect(isCudaFailure(r({ stderr: 'ggml_cuda: cudaMalloc failed' }))).toBe(true);
    expect(isCudaFailure(r({ stderr: 'cublasCreate_v2 failed' }))).toBe(true);
    expect(isCudaFailure(r({ stderr: 'cudart64_12.dll was not found' }))).toBe(true);
    expect(isCudaFailure(r({ stderr: 'could not load nvcuda.dll' }))).toBe(true);
    // the normal banner on a run that failed for another reason: stays on CUDA
    expect(isCudaFailure(r({ stderr: 'ggml_cuda_init: found 1 CUDA devices:\nerror: failed to read WAV' }))).toBe(false);
    expect(isCudaFailure(r({ stderr: 'whisper_backend_init_gpu: using CUDA0 backend' }))).toBe(false);
    expect(isCudaFailure(r({ code: null, error: 'spawn_failed' }))).toBe(true);
    expect(isCudaFailure(r({ code: 3221225781 }))).toBe(true); // STATUS_DLL_NOT_FOUND
    expect(isCudaFailure(r({ stderr: 'error: failed to open model' }))).toBe(false);
    expect(isCudaFailure(r({ code: null, timedOut: true, error: 'timeout', stderr: 'CUDA' }))).toBe(false);
    expect(isCudaFailure(r({ code: null, error: 'aborted', stderr: 'CUDA' }))).toBe(false);
  });
});

describe('WhisperEngine: the spawn it asks for', () => {
  it('model path from the verified set, fixed argv, its own run dir, the WAV on stdin, the timeout and the stdout cap', async () => {
    const calls: { spec: ProcSpec; o: { stdin?: Uint8Array; timeoutMs: number; maxStdout?: number; signal?: AbortSignal } }[] = [];
    const set: EngineSet = {
      whisper: [{ command: 'C:\\v\\engines\\whisper-cpu\\Release\\whisper-cli.exe', argsPrefix: [], variant: 'cpu', extraEnv: {} }],
      models: { small: 'C:\\v\\models\\ggml-small.bin', tiny: 'C:\\v\\models\\ggml-tiny.bin' },
      voices: {},
    };
    const ac = new AbortController();
    const w = new WhisperEngine({
      set: () => set,
      cwd,
      threads: 3,
      run: async (spec, o) => {
        calls.push({ spec, o });
        return { code: 0, stdout: ' oi\n', stderr: '', timedOut: false, truncated: false };
      },
    });
    expect(await w.transcribe(pcm(), 'small', 'final', ac.signal)).toEqual({ ok: true, text: ' oi\n', cpu: true });
    const [c] = calls;
    // 1 s: a command-length final (greedy, no fallback)
    expect(c!.spec).toEqual({ command: 'C:\\v\\engines\\whisper-cpu\\Release\\whisper-cli.exe', args: whisperArgs('C:\\v\\models\\ggml-small.bin', 3, 'final', true), cwd, extraEnv: {} });
    expect(c!.spec.args.slice(-3)).toEqual(['-bs', '1', '-nf']);
    expect(Buffer.from(c!.o.stdin!).toString('latin1', 0, 4)).toBe('RIFF');
    expect(c!.o.stdin!.byteLength).toBe(44 + 2 * 16_000);
    // 1 s of audio: the final's 20 s floor
    expect(c!.o.timeoutMs).toBe(20_000);
    expect(c!.o.maxStdout).toBe(WHISPER_STDOUT_MAX);
    expect(c!.o.signal).toBe(ac.signal);
    await w.transcribe(pcm(), 'tiny', 'partial');
    expect(calls[1]!.spec.args).toEqual(whisperArgs('C:\\v\\models\\ggml-tiny.bin', 3, 'partial'));
    // a dictation longer than WHISPER_FAST_FINAL_MAX_MS keeps the default beam search
    await w.transcribe(new Int16Array(11 * 16_000), 'small', 'final');
    expect(calls[2]!.spec.args).toEqual(whisperArgs('C:\\v\\models\\ggml-small.bin', 3, 'final', false));
    expect(calls[2]!.o.timeoutMs).toBe(whisperTimeoutMs(11 * 16_000, 'final'));
    // …but 11 s of audio holding only 2 s of speech (a long wait after the wake) is a command: fast
    await w.transcribe(new Int16Array(11 * 16_000), 'small', 'final', undefined, 2000);
    expect(calls[3]!.spec.args).toEqual(whisperArgs('C:\\v\\models\\ggml-small.bin', 3, 'final', true));
    // and a long dictation stays on the beam search whatever the audio around it
    await w.transcribe(new Int16Array(14 * 16_000), 'small', 'final', undefined, 12_000);
    expect(calls[4]!.spec.args).toEqual(whisperArgs('C:\\v\\models\\ggml-small.bin', 3, 'final', false));
  });

  const both: EngineSet = {
    whisper: [
      { command: 'C:\\v\\engines\\whisper-cuda\\Release\\whisper-cli.exe', argsPrefix: [], variant: 'cuda', extraEnv: {} },
      { command: 'C:\\v\\engines\\whisper-cpu\\Release\\whisper-cli.exe', argsPrefix: [], variant: 'cpu', extraEnv: {} },
    ],
    models: { medium: 'C:\\v\\models\\ggml-medium.bin', tiny: 'C:\\v\\models\\ggml-tiny.bin' },
    voices: {},
  };

  it('partials run on the CPU build only (never competing with the final on the GPU); the final runs on CUDA', async () => {
    const commands: string[] = [];
    const w = new WhisperEngine({
      set: () => both,
      cwd,
      threads: 2,
      run: async (spec) => {
        commands.push(spec.command);
        return { code: 0, stdout: ' oi\n', stderr: '', timedOut: false, truncated: false };
      },
    });
    expect(await w.transcribe(pcm(), 'tiny', 'partial')).toEqual({ ok: true, text: ' oi\n', cpu: true });
    expect(await w.transcribe(pcm(), 'medium', 'final')).toEqual({ ok: true, text: ' oi\n', cpu: false });
    expect(commands).toEqual(['C:\\v\\engines\\whisper-cpu\\Release\\whisper-cli.exe', 'C:\\v\\engines\\whisper-cuda\\Release\\whisper-cli.exe']);
    // no CPU build: the partial is skipped (missing), it never takes the GPU
    const cudaOnly = new WhisperEngine({ set: () => ({ ...both, whisper: [both.whisper[0]!] }), cwd, run: async (spec) => (commands.push(spec.command), { code: 0, stdout: 'x', stderr: '', timedOut: false, truncated: false }) });
    expect(await cudaOnly.transcribe(pcm(), 'tiny', 'partial')).toEqual({ ok: false, reason: 'missing' });
    expect(commands).toHaveLength(2);
  });

  it('R6: the CUDA run keeps whisper-cli\'s prints (no -np), so its error lines can be seen; the CPU run stays quiet', async () => {
    const argvs: (readonly string[])[] = [];
    const w = new WhisperEngine({
      set: () => both,
      cwd,
      run: async (spec) => {
        argvs.push(spec.args);
        return { code: 0, stdout: ' oi\n', stderr: 'ggml_cuda_init: found 1 CUDA devices', timedOut: false, truncated: false };
      },
    });
    await w.transcribe(pcm(), 'medium', 'final');
    await w.transcribe(pcm(), 'tiny', 'partial');
    expect(argvs[0]).not.toContain('-np');
    expect(argvs[1]).toContain('-np');
  });

  it('R6: a CUDA run that exits 0 with no transcript and CUDA error lines is a broken GPU, not an empty turn', async () => {
    let fallbacks = 0;
    const w = new WhisperEngine({
      set: () => both,
      cwd,
      onCudaFailed: () => fallbacks++,
      run: async (spec) =>
        spec.command.includes('cuda')
          ? { code: 0, stdout: '\n', stderr: 'CUDA error: out of memory', timedOut: false, truncated: false }
          : { code: 0, stdout: ' oi\n', stderr: '', timedOut: false, truncated: false },
    });
    expect(await w.transcribe(pcm(), 'medium', 'final')).toEqual({ ok: true, text: ' oi\n', cpu: true });
    expect(fallbacks).toBe(1);
    expect(w.cpuOnly).toBe(true);
  });

  it('logs every call to the main-process log: codes and numbers only (no text, no path)', async () => {
    const lines: [string, Record<string, unknown> | undefined][] = [];
    let t = 1000;
    const w = new WhisperEngine({
      set: () => both,
      cwd,
      threads: 2,
      now: () => t,
      log: (msg, extra) => lines.push([msg, extra]),
      run: async (spec) => {
        t += spec.command.includes('cuda') ? 2500 : 400;
        return spec.args.includes('--prompt')
          ? { code: 0, stdout: ' abre o terminal\n', stderr: '', timedOut: false, truncated: false }
          : { code: null, stdout: '', stderr: '', timedOut: true, truncated: false, error: 'timeout' };
      },
    });
    await w.transcribe(new Int16Array(32_000), 'medium', 'final');
    await w.transcribe(new Int16Array(16_000), 'tiny', 'partial');
    expect(lines).toEqual([
      ['voice: whisper call', { model: 'medium', stage: 'final', variant: 'cuda', ms: 2500, exitCode: 0, audioMs: 2000, timeoutMs: 20_000 }],
      ['voice: whisper call', { model: 'tiny', stage: 'partial', variant: 'cpu', ms: 400, exitCode: -1, audioMs: 1000, timeoutMs: 8000 }],
    ]);
    const flat = JSON.stringify(lines);
    expect(flat).not.toContain('terminal');
    expect(flat).not.toContain('ggml');
    expect(flat).not.toContain('\\\\');
  });
});

describe('WhisperEngine with the fake engines', () => {
  it('two stages: tiny gives the first half, the configured model the whole text; the audio never touches the disk', async () => {
    say('abre uma sessão do claude no infra');
    const w = new WhisperEngine({ set: () => fakeEngineSet(fixtures), cwd });
    expect(await w.transcribe(pcm(), 'tiny', 'partial')).toMatchObject({ ok: true, text: ' abre uma sessão do\n' });
    expect(await w.transcribe(pcm(), 'small', 'final')).toMatchObject({ ok: true, text: ' abre uma sessão do claude no infra\n', cpu: false });
    for (const f of filesUnder(voiceDir)) expect(fs.readFileSync(f).toString('latin1', 0, 4), f).not.toBe('RIFF');
  });

  it('CUDA that does not load falls back to the CPU build once, and says so', async () => {
    say('oi');
    fs.writeFileSync(path.join(markers, 'fake-cuda-broken'), '');
    try {
      let fallbacks = 0;
      const w = new WhisperEngine({ set: () => fakeEngineSet(fixtures), cwd, onCudaFailed: () => fallbacks++ });
      expect(await w.transcribe(pcm(), 'small', 'final')).toMatchObject({ ok: true, cpu: true });
      expect(await w.transcribe(pcm(), 'small', 'final')).toMatchObject({ ok: true, cpu: true });
      expect(fallbacks).toBe(1);
      expect(w.cpuOnly).toBe(true);
    } finally {
      fs.rmSync(path.join(markers, 'fake-cuda-broken'));
    }
  });

  it('a CUDA run that fails for another reason is an error (no CPU retry, CUDA kept)', async () => {
    say('#crash');
    let fallbacks = 0;
    const w = new WhisperEngine({ set: () => fakeEngineSet(fixtures), cwd, onCudaFailed: () => fallbacks++ });
    expect(await w.transcribe(pcm(), 'small', 'final')).toEqual({ ok: false, reason: 'error' });
    expect(fallbacks).toBe(0);
    expect(w.cpuOnly).toBe(false);
  });

  it('a run over its timeout is reported as timeout; a missing model as missing', async () => {
    say('#slow');
    const w = new WhisperEngine({ set: () => fakeEngineSet(fixtures), cwd, timeoutFor: () => 1500 });
    expect(await w.transcribe(pcm(), 'small', 'final')).toEqual({ ok: false, reason: 'timeout' });
    const none = new WhisperEngine({ set: () => ({ ...fakeEngineSet(fixtures), models: {} }), cwd });
    expect(await none.transcribe(pcm(), 'small', 'final')).toEqual({ ok: false, reason: 'missing' });
    const noBuild = new WhisperEngine({ set: () => ({ ...fakeEngineSet(fixtures), whisper: [] }), cwd });
    expect(await noBuild.transcribe(pcm(), 'small', 'final')).toEqual({ ok: false, reason: 'missing' });
  });

  it('the abort signal kills the child (a partial whose turn ended)', async () => {
    say('#slow');
    const w = new WhisperEngine({ set: () => fakeEngineSet(fixtures), cwd });
    const ac = new AbortController();
    const started = Date.now();
    const p = w.transcribe(pcm(), 'tiny', 'partial', ac.signal);
    await new Promise((r) => setTimeout(r, 300));
    expect(liveChildCount()).toBe(1);
    ac.abort();
    expect(await p).toEqual({ ok: false, reason: 'aborted' });
    expect(Date.now() - started).toBeLessThan(5000);
    await new Promise((r) => setTimeout(r, 100));
    expect(liveChildCount()).toBe(0);
    // already aborted: never spawns
    expect(await w.transcribe(pcm(), 'tiny', 'partial', ac.signal)).toEqual({ ok: false, reason: 'aborted' });
  });
});

describe('session names in the final pass prompt', () => {
  it('the final pass carries the names (read at each call); a partial carries no prompt', async () => {
    const argvs: (readonly string[])[] = [];
    let names = ['infra'];
    const w = new WhisperEngine({
      set: () => ({ whisper: [{ command: 'C:\\v\\whisper-cli.exe', argsPrefix: [], variant: 'cpu', extraEnv: {} }], models: { small: 'm', tiny: 't' }, voices: {} }),
      cwd: os.tmpdir(),
      names: () => names,
      run: async (spec) => {
        argvs.push(spec.args);
        return { code: 0, stdout: ' oi', stderr: '', timedOut: false, truncated: false };
      },
    });
    await w.transcribe(new Int16Array(16_000), 'small', 'final');
    names = ['loja'];
    await w.transcribe(new Int16Array(16_000), 'small', 'final');
    await w.transcribe(new Int16Array(16_000), 'tiny', 'partial');
    const promptOf = (a: readonly string[]) => a[a.indexOf('--prompt') + 1];
    expect(promptOf(argvs[0]!)).toBe(`${WHISPER_PROMPT} infra.`);
    expect(promptOf(argvs[1]!)).toBe(`${WHISPER_PROMPT} loja.`);
    expect(argvs[2]).not.toContain('--prompt');
  });
});
