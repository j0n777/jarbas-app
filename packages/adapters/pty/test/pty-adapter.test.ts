import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionEvent, SessionInfo } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { PtyAdapter, shellPreset, toSpawnCommand, type PtyAdapterDeps, type PtyLike, type PtyPreset } from '../src/index';

const dirs: string[] = [];
const adapters: PtyAdapter[] = [];
const extraPids: number[] = [];

afterEach(async () => {
  // Clean up every spawned process even when a test fails.
  await Promise.allSettled(adapters.splice(0).map((a) => a.stop('cleanup')));
  for (const pid of extraPids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function info(): SessionInfo {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-pty-'));
  dirs.push(root);
  return { id: 's1', nodeId: 'local', kind: 'pty', preset: 'node', projectRoot: root, title: 't', role: 'worker', status: 'starting', createdAt: 1, updatedAt: 1 };
}

function make(preset: PtyPreset, deps?: PtyAdapterDeps): PtyAdapter {
  const a = new PtyAdapter(info(), preset, deps);
  adapters.push(a);
  return a;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const nodePreset = (script: string, extra: Partial<PtyPreset> = {}): PtyPreset => ({
  id: 'node', command: process.execPath, args: () => ['-e', script], envAllow: [], ...extra,
});

// ConPTY may inject ANSI escape sequences and CRLF; strip them before matching.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

function collect(adapter: PtyAdapter) {
  const events: SessionEvent[] = [];
  adapter.onEvent((e) => events.push(e));
  const text = () => events.flatMap((e) => (e.type === 'output' ? [e.text] : [])).join('').replace(ANSI, '');
  const waitFor = async (pred: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`timeout; output so far: ${text()}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  return { events, text, waitFor };
}

function fakePty({ exitOnKill = true } = {}) {
  let onData: (d: string) => void = () => {};
  let onExit: (e: { exitCode: number; signal?: number }) => void = () => {};
  const written: string[] = [];
  let killed = 0;
  const pty: PtyLike = {
    pid: 1,
    onData: (cb) => {
      onData = cb;
      return { dispose() {} };
    },
    onExit: (cb) => {
      onExit = cb;
      return { dispose() {} };
    },
    write: (d) => {
      written.push(d);
    },
    resize() {},
    kill: () => {
      killed++;
      if (exitOnKill) queueMicrotask(() => onExit({ exitCode: 1 }));
    },
  };
  return {
    pty,
    data: (d: string) => onData(d),
    exit: (exitCode: number) => onExit({ exitCode }),
    written,
    killed: () => killed,
  };
}

describe('PtyAdapter (real pty)', () => {
  it('streams output and reports a clean exit as done', async () => {
    const a = make(nodePreset("console.log('hello-pty')"));
    const c = collect(a);
    await a.start();
    await c.waitFor(() => c.events.some((e) => e.type === 'done'));
    expect(c.text()).toContain('hello-pty');
  });

  it('reports a non-zero exit as error', async () => {
    const a = make(nodePreset('process.exit(3)'));
    const c = collect(a);
    await a.start().catch(() => {});
    await c.waitFor(() => c.events.some((e) => e.type === 'error' || e.type === 'done'));
    expect(c.events.find((e) => e.type === 'error')).toMatchObject({ code: 'exit' });
  });

  it('delivers typed input with Enter', async () => {
    const script = "process.stdout.write('ready>');process.stdin.on('data',d=>{process.stdout.write('got:'+String(d).trim()+'\\n');process.exit(0)})";
    const a = make(nodePreset(script));
    const c = collect(a);
    await a.start();
    // start() resolves on the first output byte (ConPTY may emit escape sequences before the child
    // runs): only type once the child's stdin listener is installed, or the input can be lost.
    await c.waitFor(() => c.text().includes('ready>'));
    await a.send('ping');
    await c.waitFor(() => c.text().includes('got:ping'));
  });

  it('passes only allowlisted environment variables', async () => {
    const script = "console.log('A='+(process.env.JARBAS_SECRET_TEST||'none')+' B='+(process.env.JARBAS_ALLOWED_TEST||'none'))";
    const a = make(nodePreset(script, { envAllow: ['JARBAS_ALLOWED_TEST'] }), {
      baseEnv: { ...process.env, JARBAS_SECRET_TEST: 's3cret', JARBAS_ALLOWED_TEST: 'ok' },
    });
    const c = collect(a);
    await a.start();
    await c.waitFor(() => c.text().includes('B='));
    expect(c.text()).toContain('A=none');
    expect(c.text()).toContain('B=ok');
  });

  it('stop kills the process tree and is idempotent', async () => {
    const script = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
      console.log('GRAND=' + g.pid); setInterval(()=>{},1000);`;
    const a = make(nodePreset(script));
    const c = collect(a);
    await a.start();
    await c.waitFor(() => /GRAND=\d+/.test(c.text()));
    const grand = Number(/GRAND=(\d+)/.exec(c.text())![1]);
    extraPids.push(grand);
    await a.stop('test');
    await a.stop('again');
    await new Promise((r) => setTimeout(r, 500));
    expect(() => process.kill(grand, 0)).toThrow();
  });

  it.runIf(process.platform === 'win32')('runs .cmd shims through cmd.exe with quoted arguments', async () => {
    const i = info();
    const shim = path.join(i.projectRoot, 'my shim.cmd');
    fs.writeFileSync(shim, '@echo shim-ok [%~1]\r\n');
    const a = new PtyAdapter(i, { id: 'x', command: shim, args: () => ['a b'], envAllow: [] });
    adapters.push(a);
    const c = collect(a);
    await a.start().catch(() => {});
    await c.waitFor(() => c.events.some((e) => e.type === 'done' || e.type === 'error'));
    expect(c.text()).toContain('shim-ok [a b]');
    expect(c.events.some((e) => e.type === 'done')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('stop kills shell background jobs in other process groups', async () => {
    const a = make(shellPreset);
    const c = collect(a);
    await a.start();
    await a.send('sleep 1000 & echo SLEEP=$!');
    await c.waitFor(() => /SLEEP=\d+/.test(c.text()));
    const sleepPid = Number(/SLEEP=(\d+)/.exec(c.text())![1]);
    extraPids.push(sleepPid);
    await a.stop('test');
    const end = Date.now() + 3000;
    while (Date.now() < end && alive(sleepPid)) await new Promise((r) => setTimeout(r, 50));
    expect(alive(sleepPid)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('reaps a grandchild that outlives the leader on natural exit', async () => {
    const script = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', "process.on('SIGHUP',()=>{});setInterval(()=>{},1000)"], { stdio: 'ignore' });
      g.unref(); console.log('GRAND=' + g.pid); setTimeout(() => process.exit(0), 300);`;
    const a = make(nodePreset(script));
    const c = collect(a);
    await a.start();
    await c.waitFor(() => c.events.some((e) => e.type === 'done'));
    const grand = Number(/GRAND=(\d+)/.exec(c.text())![1]);
    extraPids.push(grand);
    const end = Date.now() + 5000;
    while (Date.now() < end && alive(grand)) await new Promise((r) => setTimeout(r, 50));
    expect(alive(grand)).toBe(false);
    expect(c.events.filter((e) => e.type === 'error')).toEqual([]);
  });

  it('fails start with a clear error when the executable is missing', async () => {
    const a = make({ id: 'x', command: 'definitely-not-a-real-binary-xyz', args: () => [], envAllow: [] });
    await expect(a.start()).rejects.toThrow(/não encontrado/);
  });
});

describe('PtyAdapter (fake pty)', () => {
  it('coalesces chunks by time and size', async () => {
    const f = fakePty();
    const a = make(nodePreset(''), { spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, flushMs: 30, flushBytes: 10, readyTimeoutMs: 50 });
    const c = collect(a);
    const started = a.start();
    f.data('ab');
    await started;
    f.data('cd');
    await new Promise((r) => setTimeout(r, 60));
    expect(c.events.filter((e) => e.type === 'output')).toHaveLength(1);
    f.data('0123456789ABC'); // exceeds flushBytes → immediate flush
    expect(c.events.filter((e) => e.type === 'output')).toHaveLength(2);
  });

  it('resolves start after readyTimeoutMs when no data arrives', async () => {
    const f = fakePty();
    const a = make(nodePreset(''), { spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, readyTimeoutMs: 30 });
    await expect(a.start()).resolves.toBeUndefined();
  });

  it('rejects start with the exit code if the process exits before ready', async () => {
    const f = fakePty();
    const a = make(nodePreset(''), { spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, readyTimeoutMs: 5000 });
    const started = a.start();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    f.exit(7);
    await expect(started).rejects.toThrow(/7/);
  });

  it('send writes text then Enter; sendRaw writes as-is', async () => {
    const f = fakePty();
    const a = make(nodePreset(''), { spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, readyTimeoutMs: 10 });
    await a.start();
    await a.send('hi');
    await a.sendRaw('\x03');
    expect(f.written).toEqual(['hi', '\r', '\x03']);
  });

  it('send writes the text, then Enter as a separate write after the preset settle delay', async () => {
    const f = fakePty();
    const a = make(nodePreset('', { submitDelayMs: 120 }), { spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, readyTimeoutMs: 10 });
    await a.start();
    const t0 = Date.now();
    const sending = a.send('hi');
    await new Promise((r) => setTimeout(r, 40));
    expect(f.written).toEqual(['hi']); // a TUI that sees text+CR in one burst treats it as a paste
    await sending;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(110);
    expect(f.written).toEqual(['hi', '\r']);
  });

  it('defaults to a 30 ms settle delay for generic presets', async () => {
    const f = fakePty();
    const a = make(nodePreset(''), { spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, readyTimeoutMs: 10 });
    await a.start();
    const sending = a.send('hi');
    await new Promise((r) => setTimeout(r, 5));
    expect(f.written).toEqual(['hi']);
    await sending;
    expect(f.written).toEqual(['hi', '\r']);
  });

  it('serializes concurrent sends so text and Enter never interleave', async () => {
    const f = fakePty();
    const a = make(nodePreset('', { submitDelayMs: 20 }), { spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, readyTimeoutMs: 10 });
    await a.start();
    await Promise.all([a.send('a'), a.send('b')]);
    expect(f.written).toEqual(['a', '\r', 'b', '\r']);
  });

  it.each(['stop', 'exit'] as const)('never writes Enter to a dead pty when it %ss during the settle delay', async (how) => {
    const f = fakePty();
    let dead = false;
    const write = f.pty.write;
    f.pty.write = (d) => {
      if (dead) throw new Error('write to dead pty');
      write(d);
    };
    const kill = f.pty.kill;
    f.pty.kill = () => {
      dead = true;
      kill();
    };
    const a = make(nodePreset('', { submitDelayMs: 500 }), { spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, readyTimeoutMs: 10 });
    await a.start();
    const t0 = Date.now();
    const sending = a.send('hi');
    await new Promise((r) => setTimeout(r, 20));
    if (how === 'stop') await a.stop('test');
    else {
      dead = true;
      f.exit(0);
    }
    await sending;
    expect(Date.now() - t0).toBeLessThan(450); // the pending Enter is dropped right away, not after the delay
    expect(f.written).toEqual(['hi']);
  });

  it('respondPermission rejects (no permission channel) and resumeState is undefined', async () => {
    const a = make(nodePreset(''));
    await expect(a.respondPermission('r1', { behavior: 'allow' } as never)).rejects.toThrow(/no permission channel/);
    expect(a.resumeState()).toBeUndefined();
    expect(a.resume).toBeUndefined();
  });

  it('exposes resume only when the preset has resumeArgs, and uses them', async () => {
    const f = fakePty();
    const seen: string[][] = [];
    const a = make(nodePreset('', { resumeArgs: (_ctx, state) => ['--resume', state] }), {
      spawnPty: (_file, args) => {
        seen.push(args);
        return f.pty;
      },
      resolveExecutable: async () => 'x',
      killTree: async () => {},
      readyTimeoutMs: 10,
    });
    expect(typeof a.resume).toBe('function');
    await a.resume!('abc');
    expect(seen).toEqual([['--resume', 'abc']]);
  });

  it('stop falls back to pty.kill and emits an error when killTree rejects, and still settles', async () => {
    const f = fakePty({ exitOnKill: false });
    const a = make(nodePreset(''), {
      spawnPty: () => f.pty,
      resolveExecutable: async () => 'x',
      killTree: async () => {
        throw new Error('taskkill failed');
      },
      readyTimeoutMs: 10,
    });
    const c = collect(a);
    await a.start();
    const stopping = a.stop('test');
    setTimeout(() => f.exit(1), 20);
    await stopping;
    expect(f.killed()).toBeGreaterThanOrEqual(1);
    expect(c.events.some((e) => e.type === 'error' && /taskkill failed/.test(e.message))).toBe(true);
  });

  it('stop is safe during start() and makes start settle', async () => {
    const f = fakePty();
    let release: (v: string) => void = () => {};
    const a = make(nodePreset(''), {
      spawnPty: () => f.pty,
      resolveExecutable: () => new Promise<string>((r) => (release = r)),
      killTree: async () => {},
      readyTimeoutMs: 5000,
    });
    const started = a.start();
    const stopping = a.stop('early');
    release('x');
    await stopping;
    await expect(started).rejects.toThrow();
  });

  it('stop waits at most ~3s for exit, then settles', async () => {
    const f = fakePty({ exitOnKill: false });
    const a = make(nodePreset(''), { spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, readyTimeoutMs: 10 });
    await a.start();
    const t0 = Date.now();
    await a.stop('x');
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('stop reaps the session before killTree', async () => {
    const f = fakePty();
    const order: string[] = [];
    const a = make(nodePreset(''), {
      spawnPty: () => f.pty,
      resolveExecutable: async () => 'x',
      reapSession: async (pid) => {
        order.push(`reap:${pid}`);
      },
      killTree: async (pid) => {
        order.push(`kill:${pid}`);
      },
      readyTimeoutMs: 10,
    });
    await a.start();
    await a.stop('x');
    expect(order.slice(0, 2)).toEqual(['reap:1', 'kill:1']);
  });

  it('stop skips killTree when the process exits during the reap, and reap modes are correct', async () => {
    const f = fakePty({ exitOnKill: false });
    const calls: string[] = [];
    const a = make(nodePreset(''), {
      spawnPty: () => f.pty,
      resolveExecutable: async () => 'x',
      reapSession: async (pid, opts) => {
        calls.push(`reap:${pid}:${opts.hangup}`);
        f.exit(0);
      },
      killTree: async () => {
        calls.push('kill');
      },
      readyTimeoutMs: 10,
    });
    await a.start();
    await a.stop('x');
    expect(calls).toEqual(['reap:1:true']);
    expect(f.killed()).toBe(0);
  });

  it('natural exit reaps without hanging up the (dead) leader', async () => {
    const f = fakePty();
    const modes: boolean[] = [];
    const a = make(nodePreset(''), {
      spawnPty: () => f.pty,
      resolveExecutable: async () => 'x',
      killTree: async () => {},
      reapSession: async (_pid, opts) => {
        modes.push(opts.hangup);
      },
      readyTimeoutMs: 10,
    });
    await a.start();
    f.exit(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(modes).toEqual([false]);
  });

  it('a failing reap during stop still runs killTree and settles', async () => {
    const f = fakePty();
    let killed = false;
    const a = make(nodePreset(''), {
      spawnPty: () => f.pty,
      resolveExecutable: async () => 'x',
      reapSession: async () => {
        throw new Error('ps missing');
      },
      killTree: async () => {
        killed = true;
      },
      readyTimeoutMs: 10,
    });
    await a.start();
    await a.stop('x');
    expect(killed).toBe(true);
  });

  it('reaps the tree on natural exit without changing the emitted events', async () => {
    for (const [code, reapFails] of [[0, false], [2, true]] as const) {
      const f = fakePty();
      const reaped: number[] = [];
      const a = make(nodePreset(''), {
        spawnPty: () => f.pty,
        resolveExecutable: async () => 'x',
        killTree: async () => {},
        reapSession: async (pid) => {
          reaped.push(pid);
          if (reapFails) throw new Error('nope');
        },
        readyTimeoutMs: 10,
      });
      const c = collect(a);
      await a.start();
      f.exit(code);
      await new Promise((r) => setTimeout(r, 10));
      expect(reaped).toEqual([1]);
      const terminal = c.events.filter((e) => e.type === 'done' || e.type === 'error');
      expect(terminal).toEqual(code === 0 ? [{ type: 'done' }] : [{ type: 'error', code: 'exit', message: 'processo saiu com código 2' }]);
    }
  });

  it('gives presets a filtered baseEnv without daemon secrets', async () => {
    const f = fakePty();
    let seen: NodeJS.ProcessEnv = {};
    const a = make(
      nodePreset('', {
        envAllow: ['MY_ALLOWED'],
        args: (ctx) => {
          seen = ctx.baseEnv;
          return [];
        },
      }),
      {
        spawnPty: () => f.pty,
        resolveExecutable: async () => 'x',
        killTree: async () => {},
        reapSession: async () => {},
        readyTimeoutMs: 10,
        baseEnv: { PATH: '/bin', MY_ALLOWED: 'yes', JARBAS_CONTROL_TOKEN: 'secret', RANDOM_SECRET: 'x' },
      },
    );
    await a.start();
    expect(seen.MY_ALLOWED).toBe('yes');
    expect(seen.PATH).toBe('/bin');
    expect(seen.JARBAS_CONTROL_TOKEN).toBeUndefined();
    expect(seen.RANDOM_SECRET).toBeUndefined();
  });

  it('a throwing listener never escapes the pty callbacks', async () => {
    const f = fakePty();
    const a = make(nodePreset(''), { spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, flushBytes: 1, readyTimeoutMs: 10 });
    a.onEvent(() => {
      throw new Error('boom');
    });
    await a.start();
    expect(() => f.data('xyz')).not.toThrow();
    expect(() => f.exit(0)).not.toThrow();
  });
});

describe('toSpawnCommand', () => {
  const W = String.raw`C:\Windows`;
  const CMD = String.raw`C:\Windows\System32\cmd.exe`;
  const env = { ComSpec: CMD, SystemRoot: W };

  it('passes non-batch files through unchanged', () => {
    const exe = String.raw`C:\bin\codex.exe`;
    expect(toSpawnCommand(exe, ['a'], 'win32', env)).toEqual({ file: exe, args: ['a'] });
    expect(toSpawnCommand('/usr/bin/x.cmd', ['a'], 'darwin', env)).toEqual({ file: '/usr/bin/x.cmd', args: ['a'] });
  });

  it('runs .cmd/.bat via cmd.exe /d /s /c with quoted arguments', () => {
    const shim = String.raw`C:\Program Files\nodejs\codex.cmd`;
    expect(toSpawnCommand(shim, ['--x', 'a b'], 'win32', env)).toEqual({
      file: CMD,
      args: `/d /s /c ""${shim}" "--x" "a b""`,
    });
  });

  it('doubles trailing backslashes before the closing quote', () => {
    const shim = String.raw`C:\x\h.cmd`;
    expect(toSpawnCommand(shim, ['C:\\dir\\', 'a\\b'], 'win32', env).args).toBe(
      '/d /s /c ""C:\\x\\h.cmd" "C:\\dir\\\\" "a\\b""',
    );
  });

  it('falls back to System32 cmd.exe when ComSpec is not an absolute local path', () => {
    expect(toSpawnCommand(String.raw`C:\x\h.BAT`, [], 'win32', { ComSpec: 'evil.exe', SystemRoot: W }).file).toBe(CMD);
  });

  it('rejects arguments cmd.exe would expand', () => {
    for (const bad of ['%PATH%', 'a"b', 'x!y', 'l1\nl2']) {
      expect(() => toSpawnCommand(String.raw`C:\x\h.cmd`, [bad], 'win32', env)).toThrow(/inseguro/);
    }
  });
});

describe('PtyAdapter (Plan 2A final fixes)', () => {
  const fakeDeps = (f: ReturnType<typeof fakePty>): PtyAdapterDeps => ({ spawnPty: () => f.pty, resolveExecutable: async () => 'x', killTree: async () => {}, readyTimeoutMs: 10 });

  it('drops the delayed Enter when the submit guard refuses (an ask opened during the settle delay)', async () => {
    const f = fakePty();
    const a = make(nodePreset('', { submitDelayMs: 40 }), fakeDeps(f));
    const c = collect(a);
    let open = false;
    a.setSubmitGuard(() => !open);
    await a.start();
    const sending = a.send('hi');
    await new Promise((r) => setTimeout(r, 10));
    open = true; // a permission prompt appeared after the text was typed
    await sending;
    expect(f.written).toEqual(['hi']);
    expect(c.events).toContainEqual({ type: 'output', stream: 'system', text: 'Enter não enviado: pergunta de permissão aberta' });
    open = false;
    await a.send('ok');
    expect(f.written).toEqual(['hi', 'ok', '\r']);
  });

  it('a throwing submit guard fails closed', async () => {
    const f = fakePty();
    const a = make(nodePreset('', { submitDelayMs: 5 }), fakeDeps(f));
    a.setSubmitGuard(() => {
      throw new Error('bug');
    });
    await a.start();
    await a.send('hi');
    expect(f.written).toEqual(['hi']);
  });

  it('sendRaw waits behind a pending send so raw keys never land between text and Enter', async () => {
    const f = fakePty();
    const a = make(nodePreset('', { submitDelayMs: 40 }), fakeDeps(f));
    await a.start();
    const sending = a.send('hi');
    const raw = a.sendRaw('\x03');
    await Promise.all([sending, raw]);
    expect(f.written).toEqual(['hi', '\r', '\x03']);
  });

  it('reports whether the preset delivers the initial prompt at launch', () => {
    expect(make(nodePreset('')).deliversInitialPrompt).toBe(false);
    expect(make(nodePreset('', { initialPromptAsArg: true })).deliversInitialPrompt).toBe(true);
  });
});
