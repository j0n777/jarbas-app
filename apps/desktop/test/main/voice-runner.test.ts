import { type ChildProcess, type spawn as Spawn, spawn as realSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { encodeWav } from '@jarbas/voice';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  HEALTHY_UPTIME_MS,
  PersistentChild,
  RESTART_BACKOFF_MS,
  type SpawnFn,
  childEnv,
  killAllChildren,
  liveChildCount,
  runDirOf,
  runOnce,
} from '../../src/main/voice/runner';

const fixtures = path.resolve(__dirname, '../fixtures/voice');
/** Plays <voiceDir>. */
const voiceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-run-'));
/** The fake engines' markers live in <voiceDir>/run/. */
const markers = path.join(voiceDir, 'run');
const whisperRun = runDirOf(voiceDir, 'whisper');
const piperRun = runDirOf(voiceDir, 'piper');
fs.mkdirSync(markers, { recursive: true });
afterAll(() => {
  killAllChildren();
  fs.rmSync(voiceDir, { recursive: true, force: true });
});
const transcript = (text: string) => fs.writeFileSync(path.join(markers, 'fake-transcript.txt'), text);
const whisper = (args: string[] = []) => ({
  command: process.execPath,
  args: [path.join(fixtures, 'fake-whisper.mjs'), '-m', path.join(fixtures, 'models', 'ggml-small.bin'), '-f', '-', '-of', 'out', '-l', 'pt', '-nt', ...args],
  cwd: whisperRun,
  extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
});
const piper = () => ({ command: process.execPath, args: [path.join(fixtures, 'fake-piper.mjs'), '--model', 'x.onnx', '--output-raw'], cwd: piperRun, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
const wav = () => encodeWav(new Int16Array(1600));
const identity = (p: string) => p;

/** A spawn double: records every call (and the state of its cwd at that moment) and hands out controllable fake children. */
function fakeSpawn() {
  const calls: { command: string; args: unknown; opts: Record<string, unknown>; cwdEntries: string[] }[] = [];
  const children: (ChildProcess & { exitNow(code: number): void; killedWith: string[] })[] = [];
  const fn = ((command: string, args: unknown, opts: Record<string, unknown>) => {
    calls.push({ command, args, opts, cwdEntries: fs.readdirSync(opts.cwd as string) });
    const c = new EventEmitter() as ChildProcess & { exitNow(code: number): void; killedWith: string[] };
    Object.assign(c, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined, exitCode: null, signalCode: null, killedWith: [] });
    c.exitNow = (code: number) => {
      (c as { exitCode: number | null }).exitCode = code;
      c.emit('exit', code, null);
      c.emit('close', code, null);
    };
    c.kill = ((sig?: NodeJS.Signals) => {
      c.killedWith.push(String(sig));
      setImmediate(() => {
        (c as { signalCode: string | null }).signalCode = String(sig);
        c.emit('exit', null, sig);
        c.emit('close', null, sig);
      });
      return true;
    }) as ChildProcess['kill'];
    children.push(c);
    return c;
  }) as unknown as SpawnFn;
  return { fn, calls, children };
}

describe('childEnv (spec §5: minimal environment, never JARBAS_*)', () => {
  it('POSIX: keeps PATH, HOME and LANG only; drops everything else and any JARBAS_* spelling', () => {
    const env = childEnv(
      { PATH: '/bin', JARBAS_HOOK_TOKEN: 'secret', jarbas_control: 'x', ANTHROPIC_API_KEY: 'k', HOME: '/h', LANG: 'pt_BR.UTF-8', USER: 'u', TERM: 'xterm', LD_PRELOAD: '/evil.so' },
      { ELECTRON_RUN_AS_NODE: '1' },
      { osName: 'linux', realpath: identity },
    );
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', LANG: 'pt_BR.UTF-8', ELECTRON_RUN_AS_NODE: '1' });
  });

  it('Windows: keeps PATH, SystemRoot, TEMP and TMP only (any spelling), never the profile or app dirs', () => {
    const env = childEnv(
      { Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', TEMP: 'C:\\t', TMP: 'C:\\t', USERPROFILE: 'C:\\Users\\u', APPDATA: 'C:\\a', HOME: 'C:\\h', JARBAS_HOOK_TOKEN: 's', Jarbas_X: 'y', CUDA_PATH: 'C:\\cuda' },
      {},
      { osName: 'win32', realpath: identity },
    );
    expect(env).toEqual({ Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', TEMP: 'C:\\t', TMP: 'C:\\t' });
  });

  it('PATH: drops empty, relative and denied entries (the data dir and anything inside it)', () => {
    const env = childEnv(
      { Path: ['C:\\Windows\\System32', '', '.', 'bin', 'C:\\Users\\u\\AppData\\Roaming\\Jarbas\\voice', 'c:\\users\\U\\appdata\\roaming\\jarbas', 'C:\\Users\\u\\AppData\\Roaming\\JarbasX', 'C:\\Tools'].join(';') },
      {},
      { osName: 'win32', pathDeny: ['C:\\Users\\u\\AppData\\Roaming\\Jarbas'], realpath: identity },
    );
    expect(env.Path).toBe('C:\\Windows\\System32;C:\\Users\\u\\AppData\\Roaming\\JarbasX;C:\\Tools');
    const posix = childEnv({ PATH: '/usr/bin::./x:/home/u/.local/share/jarbas/voice/engines:/bin' }, {}, { osName: 'linux', pathDeny: ['/home/u/.local/share/jarbas'], realpath: identity });
    expect(posix.PATH).toBe('/usr/bin:/bin');
  });

  it('PATH: each entry is judged by its real location (a link into the data dir is dropped; one that does not resolve too)', () => {
    const links: Record<string, string> = { 'C:\\Tools\\innocent': 'C:\\Users\\u\\AppData\\Roaming\\Jarbas\\voice\\run', 'C:\\Tools\\ok': 'D:\\Real\\ok' };
    const env = childEnv(
      { Path: 'C:\\Tools\\innocent;C:\\Tools\\ok;C:\\Gone;C:\\Windows' },
      {},
      { osName: 'win32', pathDeny: ['C:\\Users\\u\\AppData\\Roaming\\Jarbas'], realpath: (p) => (p === 'C:\\Gone' ? undefined : (links[p] ?? p)) },
    );
    expect(env.Path).toBe('D:\\Real\\ok;C:\\Windows');
  });

  it('PATH with the real filesystem: a directory that does not exist is dropped', () => {
    const missing = path.join(voiceDir, 'does-not-exist');
    const env = childEnv({ PATH: [missing, os.tmpdir()].join(path.delimiter) }, {}, {});
    expect(env.PATH ?? env.Path).toBe(fs.realpathSync.native(os.tmpdir()));
  });

  it('refuses an extra JARBAS_* variable', () => {
    expect(() => childEnv({}, { JARBAS_X: '1' })).toThrow(/JARBAS_/);
    expect(() => childEnv({}, { jarbas_x: '1' })).toThrow(/JARBAS_/);
  });
});

describe('runOnce', () => {
  it('runs a fake whisper with the WAV on stdin; the child never sees the hook token or the test switch', async () => {
    transcript('abre uma sessão');
    const prev = { t: process.env.JARBAS_HOOK_TOKEN, v: process.env.JARBAS_TEST_VOICE };
    process.env.JARBAS_HOOK_TOKEN = 'hook-secret';
    process.env.JARBAS_TEST_VOICE = 'fake';
    try {
      const r = await runOnce(whisper(), { stdin: wav(), timeoutMs: 15_000 });
      expect(r).toMatchObject({ code: 0, timedOut: false, truncated: false });
      expect(r.error).toBeUndefined();
      expect(r.stdout.trim()).toBe('abre uma sessão');
      expect(r.stderr).not.toContain('ENV_LEAK');
    } finally {
      if (prev.t === undefined) delete process.env.JARBAS_HOOK_TOKEN;
      else process.env.JARBAS_HOOK_TOKEN = prev.t;
      if (prev.v === undefined) delete process.env.JARBAS_TEST_VOICE;
      else process.env.JARBAS_TEST_VOICE = prev.v;
    }
  });

  it('the fake engines themselves refuse a leaked JARBAS_* variable (exit 3, ENV_LEAK)', async () => {
    const r = await new Promise<{ code: number | null; err: string }>((resolve) => {
      const c = realSpawn(process.execPath, [path.join(fixtures, 'fake-piper.mjs'), '--model', 'x', '--output-raw'], {
        cwd: voiceDir,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', JARBAS_HOOK_TOKEN: 'x' },
        shell: false,
        windowsHide: true,
      });
      let err = '';
      c.stderr.on('data', (d: Buffer) => {
        err += d.toString();
      });
      c.on('close', (code) => resolve({ code, err }));
      c.stdin.end();
    });
    expect(r.code).toBe(3);
    expect(r.err).toContain('ENV_LEAK JARBAS_HOOK_TOKEN');
  });

  it('never passes a shell, and passes argv as an array, with a minimal env and hidden window', async () => {
    const spy = vi.fn(realSpawn) as unknown as typeof Spawn;
    transcript('ok');
    process.env.JARBAS_HOOK_TOKEN = 'hook-secret';
    try {
      await runOnce(whisper(), { stdin: wav(), timeoutMs: 15_000, spawnFn: spy });
    } finally {
      delete process.env.JARBAS_HOOK_TOKEN;
    }
    const call = (spy as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]!;
    expect(call[0]).toBe(process.execPath);
    expect(Array.isArray(call[1])).toBe(true);
    expect(call[2]).toMatchObject({ shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const env = (call[2] as { env: Record<string, string> }).env;
    expect(Object.keys(env).some((k) => k.toUpperCase().startsWith('JARBAS_'))).toBe(false);
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('every spawn gets a FRESH EMPTY cwd under <voiceDir>/run/<engine>/ (never the voice root), removed after exit', async () => {
    // planted next to where a child could run: neither the voice root nor run/<engine> itself is ever a cwd
    fs.writeFileSync(path.join(voiceDir, 'nvcuda.dll'), 'planted');
    fs.mkdirSync(whisperRun, { recursive: true });
    fs.writeFileSync(path.join(whisperRun, 'ggml-cuda.dll'), 'planted');
    const s = fakeSpawn();
    const p1 = runOnce({ command: 'x', args: [], cwd: whisperRun }, { timeoutMs: 10_000, spawnFn: s.fn });
    const p2 = runOnce({ command: 'x', args: [], cwd: whisperRun }, { timeoutMs: 10_000, spawnFn: s.fn });
    const [c1, c2] = s.calls.map((c) => c.opts.cwd as string);
    expect(c1).not.toBe(c2);
    for (const c of [c1!, c2!]) {
      expect(path.dirname(c)).toBe(whisperRun);
      expect(c).not.toBe(whisperRun);
    }
    expect(s.calls.map((c) => c.cwdEntries)).toEqual([[], []]);
    s.children[0]!.exitNow(0);
    s.children[1]!.exitNow(0);
    await p1;
    await p2;
    await vi.waitFor(() => expect(fs.existsSync(c1!) || fs.existsSync(c2!)).toBe(false));
    fs.rmSync(path.join(voiceDir, 'nvcuda.dll'));
    fs.rmSync(path.join(whisperRun, 'ggml-cuda.dll'));
  });

  it('a cwd that is not <voiceDir>/run/<engine> never spawns', async () => {
    const s = fakeSpawn();
    for (const bad of [voiceDir, path.join(voiceDir, 'models'), path.join(voiceDir, 'run'), path.join(voiceDir, 'run', 'Bad Name')]) {
      expect((await runOnce({ command: 'x', args: [], cwd: bad }, { timeoutMs: 1000, spawnFn: s.fn })).error, bad).toBe('spawn_failed');
    }
    expect(s.calls).toHaveLength(0);
    expect(() => runDirOf(voiceDir, '../x')).toThrow();
  });

  it('the data dir and the voice dir are always denied in PATH', async () => {
    const s = fakeSpawn();
    const prev = process.env.PATH;
    const inside = path.join(voiceDir, 'models');
    fs.mkdirSync(inside, { recursive: true });
    process.env.PATH = [inside, os.tmpdir()].join(path.delimiter);
    try {
      const p = runOnce({ command: 'x', args: [], cwd: whisperRun }, { timeoutMs: 10_000, spawnFn: s.fn });
      s.children[0]!.exitNow(0);
      await p;
    } finally {
      process.env.PATH = prev;
    }
    const env = s.calls[0]!.opts.env as Record<string, string>;
    const value = env.PATH ?? env.Path ?? '';
    expect(value.toLowerCase()).not.toContain(fs.realpathSync.native(inside).toLowerCase());
  });

  it('a call over its timeout is killed and reported', async () => {
    transcript('#slow');
    const t = Date.now();
    const r = await runOnce(whisper(), { stdin: wav(), timeoutMs: 1500 });
    expect(r.timedOut).toBe(true);
    expect(r.error).toBe('timeout');
    expect(Date.now() - t).toBeLessThan(10_000);
  });

  it('caps stdout: beyond the cap the child is killed and the call reports output_overflow', async () => {
    transcript('palavra '.repeat(5000));
    const r = await runOnce(whisper(), { stdin: wav(), timeoutMs: 15_000, maxStdout: 1000 });
    expect(r.truncated).toBe(true);
    expect(r.error).toBe('output_overflow');
    expect(r.code).not.toBe(0);
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(1000);
  });

  it('caps stderr the same way (spawn double: killed with SIGKILL)', async () => {
    const s = fakeSpawn();
    const p = runOnce({ command: 'x', args: ['a'], cwd: whisperRun }, { timeoutMs: 10_000, maxStderr: 10, spawnFn: s.fn });
    s.children[0]!.stderr!.emit('data', Buffer.from('0123456789abc'));
    const r = await p;
    expect(r).toMatchObject({ truncated: true, error: 'output_overflow' });
    expect(r.stderr).toBe('0123456789');
    expect(s.children[0]!.killedWith).toEqual(['SIGKILL']);
  });

  it('an abort kills the call', async () => {
    const s = fakeSpawn();
    const ac = new AbortController();
    const p = runOnce({ command: 'x', args: [], cwd: whisperRun }, { timeoutMs: 10_000, signal: ac.signal, spawnFn: s.fn });
    ac.abort();
    expect((await p).error).toBe('aborted');
    expect(s.children[0]!.killedWith).toEqual(['SIGKILL']);
    const already = await runOnce({ command: 'x', args: [], cwd: whisperRun }, { timeoutMs: 10_000, signal: ac.signal, spawnFn: s.fn });
    expect(already.error).toBe('aborted');
    expect(s.calls).toHaveLength(1);
  });

  it('a spawn that throws is a failed call, not an exception', async () => {
    const r = await runOnce({ command: 'x', args: [], cwd: whisperRun }, {
      timeoutMs: 1000,
      spawnFn: (() => {
        throw new Error('ENOENT');
      }) as unknown as SpawnFn,
    });
    expect(r).toMatchObject({ code: null, error: 'spawn_failed' });
  });
});

describe('PersistentChild (spec §6: restart up to 3× with 1 s, 3 s, 9 s backoff)', () => {
  it('fake clock: crash → 1 s → 3 s → 9 s → gave_up; every restart gets a fresh empty cwd', () => {
    const s = fakeSpawn();
    const delays: number[] = [];
    const pending: (() => void)[] = [];
    const events: string[] = [];
    const child = new PersistentChild(
      { command: 'piper', args: ['--model', 'm', '--output-raw'], cwd: piperRun },
      {
        onStdout: () => {},
        onStart: () => events.push('start'),
        onCrash: (n, reason) => events.push(`crash${n}:${reason}`),
        onGaveUp: () => events.push('gave_up'),
        spawnFn: s.fn,
        schedule: (fn, ms) => {
          delays.push(ms);
          pending.push(fn);
          return () => {};
        },
      },
    );
    child.start();
    expect(child.state).toBe('running');
    for (let i = 0; i < 3; i++) {
      s.children.at(-1)!.exitNow(1);
      expect(child.state).toBe('backoff');
      pending.shift()!();
    }
    s.children.at(-1)!.exitNow(1);
    expect(delays).toEqual([...RESTART_BACKOFF_MS]);
    expect(events).toEqual(['start', 'crash1:exit', 'start', 'crash2:exit', 'start', 'crash3:exit', 'start', 'gave_up']);
    expect(child.state).toBe('gave_up');
    expect(child.running).toBe(false);
    expect(child.write('x\n')).toBe(false);
    expect(s.calls.every((c) => c.opts.shell === false && Array.isArray(c.args))).toBe(true);
    expect(new Set(s.calls.map((c) => c.opts.cwd)).size).toBe(4);
    expect(s.calls.every((c) => c.cwdEntries.length === 0 && path.dirname(c.opts.cwd as string) === piperRun)).toBe(true);
  });

  it('a crash after 60 s of healthy uptime starts the backoff from 1 s again', () => {
    const s = fakeSpawn();
    const delays: number[] = [];
    const pending: (() => void)[] = [];
    let now = 0;
    const child = new PersistentChild(
      { command: 'piper', args: [], cwd: piperRun },
      {
        onStdout: () => {},
        spawnFn: s.fn,
        now: () => now,
        schedule: (fn, ms) => {
          delays.push(ms);
          pending.push(fn);
          return () => {};
        },
      },
    );
    child.start();
    s.children.at(-1)!.exitNow(1); // 1 s
    pending.shift()!();
    s.children.at(-1)!.exitNow(1); // 3 s
    pending.shift()!();
    now += HEALTHY_UPTIME_MS;
    s.children.at(-1)!.exitNow(1); // healthy for 60 s: 1 s again
    pending.shift()!();
    now += 10;
    s.children.at(-1)!.exitNow(1); // 3 s
    expect(delays).toEqual([1000, 3000, 1000, 3000]);
    expect(child.state).toBe('backoff');
  });

  it('restarts a crashing real child with the backoff, then gives up', async () => {
    const delays: number[] = [];
    const events: string[] = [];
    let child!: PersistentChild;
    child = new PersistentChild(piper(), {
      onStdout: () => {},
      onStart: () => {
        events.push('start');
        // every incarnation crashes on its first line
        setTimeout(() => child.write('#crash\n'), 50);
      },
      onCrash: (attempt) => events.push(`crash${attempt}`),
      onGaveUp: () => events.push('gave_up'),
      schedule: (fn, ms) => {
        delays.push(ms);
        const t = setTimeout(fn, 10);
        return () => clearTimeout(t);
      },
    });
    child.start();
    await vi.waitFor(() => expect(events).toContain('gave_up'), { timeout: 20_000 });
    expect(delays).toEqual([...RESTART_BACKOFF_MS]);
    expect(events).toEqual(['start', 'crash1', 'start', 'crash2', 'start', 'crash3', 'start', 'gave_up']);
    expect(child.running).toBe(false);
  });

  it('forwards stdout and stops cleanly; the fake piper counts lines in the markers dir', async () => {
    const got: Buffer[] = [];
    const child = new PersistentChild(piper(), { onStdout: (b) => got.push(b) });
    child.start();
    child.write('olá\n');
    await vi.waitFor(() => expect(Buffer.concat(got).length).toBe(300 * 2), { timeout: 10_000 });
    expect(fs.readFileSync(path.join(markers, 'fake-piper-lines.txt'), 'utf8')).toContain('3\n');
    await child.stop();
    expect(child.running).toBe(false);
    expect(child.state).toBe('stopped');
  });

  it('too much output for one written line kills the child (output_overflow) and counts as a crash', async () => {
    const s = fakeSpawn();
    const events: string[] = [];
    const child = new PersistentChild(
      { command: 'piper', args: [], cwd: piperRun },
      { onStdout: () => {}, onCrash: (n, reason) => events.push(`crash${n}:${reason}`), spawnFn: s.fn, maxStdoutPerWrite: 100, schedule: () => () => {} },
    );
    child.start();
    child.write('a\n');
    s.children[0]!.stdout!.emit('data', Buffer.alloc(80));
    child.write('b\n'); // a new line resets the budget
    s.children[0]!.stdout!.emit('data', Buffer.alloc(80));
    expect(s.children[0]!.killedWith).toEqual([]);
    s.children[0]!.stdout!.emit('data', Buffer.alloc(80));
    expect(s.children[0]!.killedWith).toEqual(['SIGKILL']);
    await vi.waitFor(() => expect(events).toEqual(['crash1:output_overflow']));
  });

  it('a child the owner found hung is killed and counts toward the same 3× backoff, then gave_up (Task 8 M-b)', async () => {
    const s = fakeSpawn();
    const events: string[] = [];
    const pending: (() => void)[] = [];
    const child = new PersistentChild(
      { command: 'piper', args: [], cwd: piperRun },
      {
        onStdout: () => {},
        onCrash: (n, reason) => events.push(`crash${n}:${reason}`),
        onGaveUp: () => events.push('gave_up'),
        spawnFn: s.fn,
        schedule: (fn) => {
          pending.push(fn);
          return () => {};
        },
      },
    );
    child.start();
    for (let i = 0; i < 3; i++) {
      child.fail('hung');
      expect(s.children.at(-1)!.killedWith).toEqual(['SIGKILL']);
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      pending.shift()!();
    }
    child.fail('hung');
    await vi.waitFor(() => expect(events.at(-1)).toBe('gave_up'));
    expect(events).toEqual(['crash1:hung', 'crash2:hung', 'crash3:hung', 'gave_up']);
    expect(child.state).toBe('gave_up');
    // nothing to fail when there is no child
    expect(() => child.fail('hung')).not.toThrow();
  });
});

// LAST: killAllChildren sets the module's permanent "quitting" flag
describe('killAllChildren (app quit)', () => {
  it('kills every live child at once: the real process exits, the state is stopped, no restart is ever scheduled, nothing spawns afterwards', async () => {
    const schedule = vi.fn(() => () => {});
    const child = new PersistentChild(piper(), { onStdout: () => {}, schedule });
    child.start();
    const pid = child.pid!;
    expect(pid).toBeGreaterThan(0);
    expect(liveChildCount()).toBeGreaterThan(0);
    killAllChildren();
    expect(liveChildCount()).toBe(0);
    expect(child.running).toBe(false);
    expect(child.state).toBe('stopped');
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 200));
    expect(schedule).not.toHaveBeenCalled();

    // after quit: start() is refused, runOnce never spawns
    const s = fakeSpawn();
    const late = new PersistentChild({ command: 'x', args: [], cwd: piperRun }, { onStdout: () => {}, spawnFn: s.fn, schedule });
    late.start();
    expect(late.state).toBe('stopped');
    expect((await runOnce({ command: 'x', args: [], cwd: whisperRun }, { timeoutMs: 1000, spawnFn: s.fn })).error).toBe('spawn_failed');
    expect(s.calls).toHaveLength(0);
    expect(schedule).not.toHaveBeenCalled();
  });
});
