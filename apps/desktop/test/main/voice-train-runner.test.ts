import { type ChildProcess, spawn as realSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { encodeWav } from '@jarbas/voice';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { type SpawnFn, childEnv, spawnFixed } from '../../src/main/voice/runner';
import { TRAIN_LINE_MAX, TrainLineParser } from '../../src/main/voice/setup/train-protocol';
import { PREPARE_ENV_ALLOW_WIN, TRAIN_LOG_MAX, TRAIN_TIMEOUT_MS, type TrainCommands, TrainRunner, realTrainCommands } from '../../src/main/voice/setup/train-runner';

const fixtures = path.resolve(__dirname, '../fixtures/voice');
const repoModel = path.resolve(__dirname, '../../resources/voice/jarbas.onnx');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-train-runner-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const done = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ step: 'done', pct: 100, detail: 'ok', result: { verify_ok: true, detection: 0.9, false_per_hour: 0.5, model: 'jarbas-user.onnx', sha256: 'a'.repeat(64), ...over } });

describe('TrainLineParser (strict JSON lines, bounded)', () => {
  it('progress and done lines, across chunk boundaries and CRLF', () => {
    const p = new TrainLineParser();
    expect(p.push('{"step":"fetch","pct":0,"detail":"start"}\r\n{"step":"fe')).toEqual([{ kind: 'progress', step: 'fetch', pct: 0 }]);
    expect(p.push('tch","pct":5,"detail":"ok"}\n')).toEqual([{ kind: 'progress', step: 'fetch', pct: 5 }]);
    const d = p.push(`${done()}\n`)!;
    expect(d[0]).toMatchObject({ kind: 'done', result: { verify_ok: true } });
    expect(p.end()).toBe(true);
  });

  it('anything off the schema breaks the protocol for good', () => {
    const bad = [
      'not json\n',
      '{"step":"fetch","pct":0}\n',
      '{"step":"fetch","pct":0,"detail":"x","extra":1}\n',
      '{"step":"delete","pct":0,"detail":"x"}\n',
      '{"step":"fetch","pct":101,"detail":"x"}\n',
      `${done({ model: '../../evil.onnx' })}\n`,
      `${done({ sha256: 'xyz' })}\n`,
      `${'x'.repeat(TRAIN_LINE_MAX + 1)}`,
    ];
    for (const b of bad) {
      const p = new TrainLineParser();
      expect(p.push(b), b.slice(0, 40)).toBeUndefined();
      expect(p.push('{"step":"fetch","pct":0,"detail":"x"}\n')).toBeUndefined();
    }
    const after = new TrainLineParser();
    after.push(`${done()}\n`);
    expect(after.push('{"step":"fetch","pct":0,"detail":"x"}\n')).toBeUndefined();
    const tail = new TrainLineParser();
    tail.push('{"step":"fetch"');
    expect(tail.end()).toBe(false);
  });
});

/** A session folder with `n` clips, and an out dir whose markers dir is <voice>/run (the fake reads fake-train.txt there). */
let seq = 0;
function workspace(n = 16, extraArgs: string[] = []) {
  const root = path.join(tmp, `w${++seq}`);
  const user = path.join(root, 'rec');
  const voice = path.join(root, 'data', 'voice');
  const out = path.join(voice, 'wake', 'staging');
  const wakeword = path.join(root, 'wakeword');
  for (const d of [user, out, path.join(voice, 'run'), wakeword]) fs.mkdirSync(d, { recursive: true });
  for (let i = 1; i <= n; i++) fs.writeFileSync(path.join(user, `${String(i).padStart(2, '0')}.wav`), encodeWav(new Int16Array(3200)));
  const commands: TrainCommands = {
    pipeline: { command: process.execPath, argsPrefix: [path.join(fixtures, 'fake-pipeline.mjs'), '--fake-model', repoModel, ...extraArgs], extraEnv: { ELECTRON_RUN_AS_NODE: '1' } },
    prepare: { command: process.execPath, argsPrefix: [path.join(fixtures, 'fake-pipeline.mjs'), '--prepare-env'], extraEnv: { ELECTRON_RUN_AS_NODE: '1' } },
    cwd: wakeword,
    envReady: () => true,
    available: () => true,
  };
  const logFile = path.join(voice, 'wake', 'train.log');
  const mode = (m: string) => fs.writeFileSync(path.join(voice, 'run', 'fake-train.txt'), m);
  return { root, user, out, wakeword, commands, logFile, mode, dataDir: path.join(root, 'data') };
}
/** Spawn double: records the call and hands out a controllable child. */
function fakeSpawn() {
  const calls: { command: string; args: string[]; opts: Record<string, unknown> }[] = [];
  type FakeChild = ChildProcess & { stdout: PassThrough; stderr: PassThrough; finish(code: number): void; killedWith: string[] };
  const children: FakeChild[] = [];
  const fn = ((command: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ command, args, opts });
    const c = new EventEmitter() as FakeChild;
    Object.assign(c, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: null, pid: undefined, exitCode: null, signalCode: null, killedWith: [] });
    c.finish = (code) => {
      c.emit('exit', code, null);
      c.emit('close', code, null);
    };
    c.kill = ((sig?: string) => {
      c.killedWith.push(String(sig));
      setImmediate(() => c.finish(1));
      return true;
    }) as ChildProcess['kill'];
    children.push(c);
    return c;
  }) as unknown as SpawnFn;
  return { fn, calls, children };
}

describe('TrainRunner (spec 3B.1 §4: the same isolation as the engines)', () => {
  it('success with the fake pipeline: progress in order, the done result, the log', async () => {
    const w = workspace();
    const r = new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [w.dataDir] });
    const steps: string[] = [];
    const out = await r.train(w.user, w.out, (step, pct) => steps.push(`${step}:${pct}`));
    expect(out).toMatchObject({ ok: true, result: { verify_ok: true, model: 'jarbas-user.onnx' } });
    expect(steps).toEqual(['fetch:0', 'fetch:5', 'generate:5', 'generate:40', 'train:40', 'train:85', 'evaluate:85', 'evaluate:95', 'verify:95']);
    expect(fs.readFileSync(w.logFile, 'utf8')).toContain('fake generate');
    expect(r.running).toBe(false);
  });

  it('never a shell; argv is an array; cwd is tools/wakeword; stdin ignored; paths only from main', async () => {
    const w = workspace();
    const s = fakeSpawn();
    const r = new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [w.dataDir], spawnFn: s.fn });
    const p = r.train(w.user, w.out, () => {});
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    const call = s.calls[0]!;
    expect(call.command).toBe(process.execPath);
    expect(call.args).toEqual([path.join(fixtures, 'fake-pipeline.mjs'), '--fake-model', repoModel, '--user-dir', w.user, '--out', w.out, '--json-progress']);
    expect(call.opts).toMatchObject({ cwd: w.wakeword, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const env = call.opts.env as Record<string, string>;
    expect(Object.keys(env).some((k) => k.toUpperCase().startsWith('JARBAS_'))).toBe(false);
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
    s.children[0]!.stdout!.write(`${done()}\n`);
    await new Promise((res) => setImmediate(res)); // the line is read before the child closes
    s.children[0]!.finish(0);
    expect(await p).toMatchObject({ ok: true });
  });

  it('the trainer never sees JARBAS_* (the fake exits 3 on a leak; positive control with a leaking spawn)', async () => {
    const w = workspace();
    process.env.JARBAS_HOOK_TOKEN = 'segredo';
    try {
      const clean = await new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [] }).train(w.user, w.out, () => {});
      expect(clean.ok).toBe(true);
      const leaking = ((cmd: string, args: string[], opts: Record<string, unknown>) =>
        realSpawn(cmd, args, { ...opts, env: { ...(opts.env as Record<string, string>), JARBAS_HOOK_TOKEN: 'segredo' } } as never)) as unknown as SpawnFn;
      const leaked = await new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [], spawnFn: leaking }).train(w.user, w.out, () => {});
      expect(leaked).toMatchObject({ ok: false, code: 'train_failed' });
      expect(fs.readFileSync(w.logFile, 'utf8')).toContain('ENV_LEAK');
    } finally {
      delete process.env.JARBAS_HOOK_TOKEN;
    }
  });

  it('verify failed, a failing step, garbage on stdout → protocol', async () => {
    const v = workspace();
    v.mode('#fail-verify');
    expect(await new TrainRunner({ commands: v.commands, logFile: v.logFile, pathDeny: [] }).train(v.user, v.out, () => {})).toMatchObject({
      ok: false,
      code: 'verify_failed',
      step: 'verify',
      result: { verify_ok: false },
    });
    const t = workspace();
    t.mode('#fail-train');
    expect(await new TrainRunner({ commands: t.commands, logFile: t.logFile, pathDeny: [] }).train(t.user, t.out, () => {})).toEqual({ ok: false, code: 'train_failed', step: 'train' });
    const g = workspace();
    g.mode('#garbage');
    expect(await new TrainRunner({ commands: g.commands, logFile: g.logFile, pathDeny: [] }).train(g.user, g.out, () => {})).toMatchObject({ ok: false, code: 'protocol' });
  });

  it('--fail-at: the failing step is reported (generate, evaluate); verify → verify_failed', async () => {
    for (const step of ['generate', 'evaluate'] as const) {
      const w = workspace(16, ['--fail-at', step]);
      expect(await new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [] }).train(w.user, w.out, () => {})).toEqual({ ok: false, code: 'train_failed', step });
    }
    const v = workspace(16, ['--fail-at', 'verify']);
    expect(await new TrainRunner({ commands: v.commands, logFile: v.logFile, pathDeny: [] }).train(v.user, v.out, () => {})).toMatchObject({ ok: false, code: 'verify_failed', step: 'verify' });
  });

  it('a clean exit without the done line, or a nonzero exit after it, is not a success', async () => {
    const w = workspace();
    const s = fakeSpawn();
    const r = new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [], spawnFn: s.fn });
    const p = r.train(w.user, w.out, () => {});
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    s.children[0]!.stdout!.write('{"step":"fetch","pct":0,"detail":"start"}\n');
    await new Promise((res) => setImmediate(res));
    s.children[0]!.finish(0);
    expect(await p).toEqual({ ok: false, code: 'train_failed', step: 'fetch' });
    const p2 = r.train(w.user, w.out, () => {});
    await vi.waitFor(() => expect(s.calls).toHaveLength(2));
    s.children[1]!.stdout!.write(`${done()}\n`);
    await new Promise((res) => setImmediate(res));
    s.children[1]!.finish(1);
    expect(await p2).toMatchObject({ ok: false, code: 'train_failed' });
  });

  it('the default timeout is 90 min (fake clock): the trainer is killed then, not before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const w = workspace(0);
      const s = fakeSpawn();
      const r = new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [], spawnFn: s.fn });
      expect(TRAIN_TIMEOUT_MS).toBe(90 * 60_000);
      const p = r.train(w.user, w.out, () => {});
      expect(s.calls).toHaveLength(1);
      vi.advanceTimersByTime(TRAIN_TIMEOUT_MS - 1);
      expect(s.children[0]!.killedWith).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(s.children[0]!.killedWith).toEqual(['SIGKILL']);
      expect(await p).toMatchObject({ ok: false, code: 'train_timeout' });
      expect(r.running).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a trainer that exited while a grandchild holds its pipes (exit, never close) still ends: on its own, on cancel, on timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const w = workspace(0);
      const s = fakeSpawn();
      const stuck = (i: number) => {
        const c = s.children[i]!;
        c.kill = (() => true) as ChildProcess['kill']; // the pid is already dead: a kill changes nothing
        return c;
      };
      // 1) the trainer died mid-step: no close ever, the run still ends (train_failed) after the grace
      const r = new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [], spawnFn: s.fn });
      const p1 = r.train(w.user, w.out, () => {});
      const a = stuck(0);
      a.stdout.write('{"step":"train","pct":40,"detail":"start"}\n');
      await new Promise((res) => setImmediate(res));
      a.emit('exit', 1, null);
      vi.advanceTimersByTime(1999);
      expect(r.running).toBe(true);
      vi.advanceTimersByTime(1);
      expect(await p1).toEqual({ ok: false, code: 'train_failed', step: 'train' });
      expect(a.stdout.destroyed).toBe(true);
      // 2) cancel on a child that neither exits nor closes
      const p2 = r.train(w.user, w.out, () => {});
      stuck(1);
      r.cancel();
      vi.advanceTimersByTime(2000);
      expect(await p2).toMatchObject({ ok: false, code: 'train_cancelled' });
      expect(r.running).toBe(false);
      // 3) the 45-min timeout on the same kind of child
      const p3 = r.train(w.user, w.out, () => {});
      stuck(2);
      vi.advanceTimersByTime(TRAIN_TIMEOUT_MS + 2000);
      expect(await p3).toMatchObject({ ok: false, code: 'train_timeout' });
      expect(r.running).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a throwing progress listener neither stops nor fails the run', async () => {
    const w = workspace();
    const out = await new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [] }).train(w.user, w.out, () => {
      throw new Error('ui gone');
    });
    expect(out).toMatchObject({ ok: true });
  });

  it('timeout kills the trainer; cancel kills it too', async () => {
    const w = workspace();
    w.mode('#slow');
    const r = new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [], timeoutMs: 800 });
    expect(await r.train(w.user, w.out, () => {})).toMatchObject({ ok: false, code: 'train_timeout' });
    expect(r.running).toBe(false);
    const c = new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [] });
    const p = c.train(w.user, w.out, () => {});
    await vi.waitFor(() => expect(c.running).toBe(true));
    await vi.waitFor(() => expect(fs.readFileSync(w.logFile, 'utf8')).toContain('fake fetch'));
    c.cancel();
    expect(await p).toMatchObject({ ok: false, code: 'train_cancelled' });
    expect(c.running).toBe(false);
  });

  it('one run at a time; the log is capped at 1 MB', async () => {
    const w = workspace();
    const s = fakeSpawn();
    const r = new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [], spawnFn: s.fn });
    const p = r.train(w.user, w.out, () => {});
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    expect(await r.train(w.user, w.out, () => {})).toMatchObject({ ok: false, code: 'train_failed' });
    expect(s.calls).toHaveLength(1);
    s.children[0]!.stderr!.write(Buffer.alloc(TRAIN_LOG_MAX + 500_000, 0x61));
    await new Promise((res) => setImmediate(res));
    s.children[0]!.finish(1);
    await p;
    const size = fs.statSync(w.logFile).size;
    expect(size).toBeLessThanOrEqual(TRAIN_LOG_MAX); // header and truncation marker included
    expect(size).toBeGreaterThan(TRAIN_LOG_MAX - 64);
    expect(fs.readFileSync(w.logFile, 'utf8')).toContain('[log truncado em 1 MB]');
  });

  it('prepareEnv runs the prepare command (fake setup.ps1); ok only with exit 0 and the venv present', async () => {
    const w = workspace();
    expect(await new TrainRunner({ commands: w.commands, logFile: w.logFile, pathDeny: [] }).prepareEnv()).toBe('ok');
    const missing = { ...w.commands, envReady: () => false };
    expect(await new TrainRunner({ commands: missing, logFile: w.logFile, pathDeny: [] }).prepareEnv()).toBe('failed');
    const none = { ...w.commands, prepare: undefined };
    expect(await new TrainRunner({ commands: none, logFile: w.logFile, pathDeny: [] }).prepareEnv()).toBe('failed');
  });
});

describe('the real commands (never run in tests)', () => {
  it('Windows: the venv python + run_pipeline.py; powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File setup.ps1 -InstallPython', () => {
    const dir = 'C:\\repo\\tools\\wakeword';
    const w = path.win32;
    const c = realTrainCommands(dir, 'win32', { SystemRoot: 'C:\\Windows' });
    expect(c.pipeline.command).toBe(w.join(dir, '.venv', 'Scripts', 'python.exe'));
    expect(c.pipeline.argsPrefix).toEqual([w.join(dir, 'run_pipeline.py')]);
    expect(c.pipeline.extraEnv).toMatchObject({ PYTHONIOENCODING: 'utf-8', PYTHONNOUSERSITE: '1' });
    expect(c.prepare?.command).toBe(w.join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
    expect(c.prepare?.argsPrefix).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', w.join(dir, 'setup.ps1'), '-InstallPython']);
    expect(c.prepare?.allowEnv).toEqual(PREPARE_ENV_ALLOW_WIN);
    expect(c.cwd).toBe(dir);
    expect(realTrainCommands('/repo/tools/wakeword', 'linux', {}).prepare).toBeUndefined();
  });

  it('childEnv: `allow` adds names (case-insensitive on Windows) but never JARBAS_*', () => {
    const src = { Path: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local', JARBAS_HOOK_TOKEN: 't', SECRET: 's' };
    const env = childEnv(src, {}, { osName: 'win32', allow: ['localappdata'], realpath: (p) => p });
    expect(env.LOCALAPPDATA).toBe('C:\\Users\\x\\AppData\\Local');
    expect(env.SECRET).toBeUndefined();
    expect(env.JARBAS_HOOK_TOKEN).toBeUndefined();
    expect(() => childEnv(src, {}, { osName: 'win32', allow: ['JARBAS_HOOK_TOKEN'] })).toThrow();
  });

  it('spawnFixed refuses a relative command or cwd', () => {
    expect(() => spawnFixed({ command: 'python', args: [], cwd: tmp })).toThrow();
    expect(() => spawnFixed({ command: process.execPath, args: [], cwd: 'tools/wakeword' })).toThrow();
  });
});
