import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killTree } from '@jarbas/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonSupervisor, type SupervisorEvent, type SupervisorOptions } from '../../src/main/supervisor';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/fake-daemon.mjs');

let dir: string;
let sup: DaemonSupervisor | undefined;
let events: SupervisorEvent[];
let logs: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-sup-'));
  events = [];
  logs = [];
});
afterEach(async () => {
  await sup?.stop();
  sup = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readLog = () => (fs.existsSync(path.join(dir, 'log.txt')) ? fs.readFileSync(path.join(dir, 'log.txt'), 'utf8') : '');
const waitFor = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

function make(mode: string, extra: Partial<SupervisorOptions> = {}): DaemonSupervisor {
  sup = new DaemonSupervisor({
    spawn: {
      command: process.execPath,
      args: [fixture, '--exit-on-stdin-close', '--data-dir', dir],
      cwd: dir,
      env: { ...process.env, FAKE_DAEMON_MODE: mode, FAKE_DAEMON_DIR: dir },
    },
    runtimeDir: dir,
    onEvent: (e) => events.push(e),
    log: (msg, x) => logs.push(`${msg} ${JSON.stringify(x ?? {})}`),
    readyTimeoutMs: 3000,
    shutdownWaitMs: 2000,
    runtimeFileWaitMs: 300,
    backoff: { initialMs: 20, maxMs: 80, maxRestarts: 5, windowMs: 60_000 },
    ...extra,
  });
  return sup;
}

describe('DaemonSupervisor', () => {
  it('reads the ready line (skipping noise) and passes the arguments through', async () => {
    const info = await make('ready').start();
    expect(info).toMatchObject({ port: 4242, external: false, dataDir: dir });
    expect(info.controlToken).toMatch(/^CTRL-/);
    expect(info.readToken).toMatch(/^READ-/);
    expect(readLog()).toContain(JSON.stringify(['--exit-on-stdin-close', '--data-dir', dir]));
    expect(events.map((e) => e.type)).toEqual(['ready']);
  });

  it('never logs credentials', async () => {
    const info = await make('ready').start();
    await sup!.stop();
    const all = logs.join('\n') + JSON.stringify(events.filter((e) => e.type !== 'ready'));
    expect(all).not.toContain(info.controlToken!);
    expect(all).not.toContain(info.readToken);
  });

  it('already_running: reads the read token and port from run/daemon.json (external daemon, no control token)', async () => {
    fs.mkdirSync(path.join(dir, 'run'));
    fs.writeFileSync(
      path.join(dir, 'run', 'daemon.json'),
      JSON.stringify({ pid: process.pid, port: 5151, readToken: 'R'.repeat(43), nodeId: 'n', startedAt: 1, protocolVersion: 4 }),
    );
    const info = await make('already_running').start();
    expect(info).toEqual({ port: 5151, readToken: 'R'.repeat(43), external: true, pid: process.pid, dataDir: dir });
    expect(info.controlToken).toBeUndefined();
  });

  it('already_running without a line (exit code 3) is recognised too', async () => {
    fs.mkdirSync(path.join(dir, 'run'));
    fs.writeFileSync(
      path.join(dir, 'run', 'daemon.json'),
      JSON.stringify({ pid: process.pid, port: 5152, readToken: 'R'.repeat(43), nodeId: 'n', startedAt: 1, protocolVersion: 4 }),
    );
    expect(await make('already_running_silent').start()).toMatchObject({ port: 5152, external: true });
  });

  it('already_running with no usable runtime file fails after the restart budget', async () => {
    await expect(make('already_running').start()).rejects.toThrow();
    expect(events.at(-1)).toMatchObject({ type: 'failed' });
  });

  it('logs why the daemon restarted: its exit code and the reason of the restart', async () => {
    await make('crash-once').start();
    await waitFor(() => events.filter((e) => e.type === 'ready').length === 2);
    const text = logs.join('\n');
    expect(text).toMatch(/supervisor: daemon exited .*"code":/);
    expect(text).toMatch(/supervisor: restarting the daemon .*"reason":"o Jarbas saiu \(código/);
  });

  it('restarts a crashed daemon and reports the new credentials', async () => {
    const first = await make('crash-once').start();
    await waitFor(() => events.filter((e) => e.type === 'ready').length === 2);
    const types = events.map((e) => e.type);
    expect(types).toEqual(['ready', 'exited', 'restarting', 'ready']);
    const second = (events[3] as Extract<SupervisorEvent, { type: 'ready' }>).info;
    expect(second.controlToken).not.toBe(first.controlToken);
  });

  it('backs off exponentially (capped) and gives up after 5 restarts in the window', async () => {
    await make('crash').start();
    await waitFor(() => events.some((e) => e.type === 'failed'), 10_000);
    const delays = events.flatMap((e) => (e.type === 'restarting' ? [e.delayMs] : []));
    expect(delays).toEqual([20, 40, 80, 80, 80]);
    expect(readLog().match(/ start /g)?.length).toBe(6);
    expect(events.at(-1)).toMatchObject({ type: 'failed' });
  });

  it('a daemon that reports an error is retried, then fails', async () => {
    await expect(make('error').start()).rejects.toThrow(/bad args/);
    expect(events.filter((e) => e.type === 'restarting').length).toBe(5);
  });

  it('times out waiting for ready', async () => {
    await expect(make('silent', { readyTimeoutMs: 200, backoff: { initialMs: 10, maxMs: 10, maxRestarts: 0, windowMs: 1000 } }).start()).rejects.toThrow(/ready/);
  });

  it('a ready timeout rejects only after the slow child is gone (the next attempt never meets its lock)', async () => {
    await expect(make('silent', { readyTimeoutMs: 200, backoff: { initialMs: 10, maxMs: 10, maxRestarts: 0, windowMs: 1000 } }).start()).rejects.toThrow(/ready/);
    const pid = Number(/^(\d+) start/m.exec(readLog())![1]);
    expect(isAlive(pid)).toBe(false);
  });

  it('already_running while the other daemon is still starting: waits for its run/daemon.json (no failure logged)', async () => {
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      fs.mkdirSync(path.join(dir, 'run'));
      setTimeout(
        () =>
          fs.writeFileSync(
            path.join(dir, 'run', 'daemon.json'),
            JSON.stringify({ pid: sleeper.pid, port: 5153, readToken: 'R'.repeat(43), nodeId: 'n', startedAt: 1, protocolVersion: 4 }),
          ),
        600,
      );
      // no runtimeFileWaitMs: the wait defaults to the ready timeout (here 3 s), not a fixed short one
      const info = await make('already_running', { runtimeFileWaitMs: undefined }).start();
      expect(info).toMatchObject({ external: true, pid: sleeper.pid, port: 5153 });
      expect(logs.filter((l) => l.startsWith('supervisor: start failed'))).toEqual([]);
      expect(events.map((e) => e.type)).toEqual(['ready']);
    } finally {
      sleeper.kill();
    }
  });

  it('killSync (last resort at process exit) also drops the daemon.json and lock files the killed daemon left', async () => {
    const info = await make('hang').start();
    const run = path.join(dir, 'run');
    fs.mkdirSync(run);
    fs.writeFileSync(path.join(run, 'daemon.json'), JSON.stringify({ pid: info.pid, port: 4242, readToken: 'R'.repeat(43), nodeId: 'n', startedAt: 1, protocolVersion: 4 }));
    fs.writeFileSync(path.join(run, 'daemon.lock.db'), '');
    fs.writeFileSync(path.join(run, 'daemon.lock.db-journal'), 'x');
    sup!.killSync();
    expect(isAlive(info.pid!)).toBe(false);
    expect(fs.readdirSync(run)).toEqual([]);
  });

  it('killSync leaves the files of a daemon that is not the one it killed', async () => {
    const info = await make('hang').start();
    const run = path.join(dir, 'run');
    fs.mkdirSync(run);
    const other = { pid: process.pid, port: 4242, readToken: 'R'.repeat(43), nodeId: 'n', startedAt: 1, protocolVersion: 4 };
    fs.writeFileSync(path.join(run, 'daemon.json'), JSON.stringify(other));
    sup!.killSync();
    expect(isAlive(info.pid!)).toBe(false);
    expect(fs.existsSync(path.join(run, 'daemon.json'))).toBe(true);
  });

  it('stop() asks for shutdown, closes stdin and waits for the exit', async () => {
    const requestShutdown = vi.fn(async () => {});
    const info = await make('ready', { requestShutdown }).start();
    await sup!.stop();
    expect(requestShutdown).toHaveBeenCalledTimes(1);
    expect(readLog()).toContain('stdin-end');
    expect(isAlive(info.pid!)).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['ready']); // a requested stop is not a crash: no restart
  });

  it('stop() kills the tree when the daemon ignores shutdown', async () => {
    const kill = vi.fn((pid: number) => killTree(pid));
    const info = await make('hang', { shutdownWaitMs: 300, killTree: kill }).start();
    await sup!.stop();
    expect(kill).toHaveBeenCalledWith(info.pid);
    await waitFor(() => !isAlive(info.pid!));
  });

  it('a failed start never leaves a live child behind (error line without exit)', async () => {
    await expect(make('error-linger', { backoff: { initialMs: 10, maxMs: 10, maxRestarts: 0, windowMs: 1000 } }).start()).rejects.toThrow(/bad args/);
    const pid = Number(/^(\d+) start/m.exec(readLog())![1]);
    await waitFor(() => !isAlive(pid));
  });

  it('after an external daemon dies, start() again spawns our own', async () => {
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.mkdirSync(path.join(dir, 'run'));
    fs.writeFileSync(
      path.join(dir, 'run', 'daemon.json'),
      JSON.stringify({ pid: sleeper.pid, port: 5153, readToken: 'R'.repeat(43), nodeId: 'n', startedAt: 1, protocolVersion: 4 }),
    );
    const s = make('already-once');
    const ext = await s.start();
    expect(ext).toMatchObject({ external: true, pid: sleeper.pid });
    expect(s.isAlive(ext)).toBe(true);
    sleeper.kill();
    await waitFor(() => !s.isAlive(ext));
    const own = await s.start();
    expect(own).toMatchObject({ external: false, port: 4242 });
    expect(s.isAlive(own)).toBe(true);
  });

  it('stop() racing a pending start: start rejects and nothing is left running', async () => {
    const s = make('ready');
    const started = s.start();
    const stopped = s.stop();
    await expect(started).rejects.toThrow(/parado/);
    await stopped;
    await new Promise((r) => setTimeout(r, 300));
    for (const m of readLog().matchAll(/^(\d+) start/gm)) expect(isAlive(Number(m[1]))).toBe(false);
  });

  it('start() is single-flight', async () => {
    const s = make('ready');
    const [a, b] = await Promise.all([s.start(), s.start()]);
    expect(a).toBe(b);
    expect(readLog().match(/ start /g)?.length).toBe(1);
  });

  it('stop() during a pending restart cancels it', async () => {
    await make('crash', { backoff: { initialMs: 500, maxMs: 500, maxRestarts: 5, windowMs: 60_000 } }).start();
    await waitFor(() => events.some((e) => e.type === 'restarting'));
    await sup!.stop();
    await new Promise((r) => setTimeout(r, 700));
    expect(readLog().match(/ start /g)?.length).toBe(1);
  });
});
