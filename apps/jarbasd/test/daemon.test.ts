import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdapterFactory } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { SessionInfo } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonAlreadyRunningError, type RunningDaemon, startDaemon } from '../src/daemon';
import { acquireLock, readRuntimeFile, type RuntimeInfo } from '../src/runtime-file';
import { connect } from './helpers/client';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const children: ChildProcess[] = [];
const newDataDir = () => {
  const d = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-daemon-')), 'data');
  dirs.push(path.dirname(d));
  return d;
};
afterEach(async () => {
  const alive = children.splice(0).filter((c) => c.exitCode === null && c.signalCode === null);
  const gone = alive.map((c) => new Promise<void>((r) => c.once('exit', () => r())));
  for (const c of alive) c.kill('SIGKILL');
  await Promise.all(gone);
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const start = async (dataDir: string) => {
  const d = await startDaemon({ dataDir, factories: { pty: new FakeAdapterFactory() } });
  daemons.push(d);
  return d;
};

describe('daemon lifecycle', () => {
  it('writes a runtime file that lets clients connect, and removes it on shutdown', async () => {
    const dataDir = newDataDir();
    const d = await start(dataDir);
    const info = readRuntimeFile(dataDir);
    expect(info).toMatchObject({ port: d.port, readToken: d.readToken, pid: process.pid, protocolVersion: 9 });
    expect(info).not.toHaveProperty('controlToken');
    expect(info).not.toHaveProperty('token');
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(dataDir, 'run', 'daemon.json')).mode & 0o777).toBe(0o600);
    }
    const c = await connect(info!.port, info!.readToken);
    expect(await c.waitFor((m) => m.type === 'hello')).toMatchObject({ capability: 'read' });
    c.close();
    await d.shutdown();
    daemons.length = 0;
    expect(readRuntimeFile(dataDir)).toBeUndefined();
  });

  it('refuses to start a second daemon on the same data dir', async () => {
    const dataDir = newDataDir();
    await start(dataDir);
    await expect(startDaemon({ dataDir, factories: {} })).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
  });

  it('generates fresh, distinct 256-bit tokens each start', async () => {
    const dataDir = newDataDir();
    const a = await start(dataDir);
    const { controlToken: controlA, readToken: readA } = a;
    await a.shutdown();
    daemons.length = 0;
    const b = await start(dataDir);
    expect(b.controlToken).not.toBe(controlA);
    expect(b.readToken).not.toBe(readA);
    expect(b.controlToken).not.toBe(b.readToken);
    expect(Buffer.from(b.controlToken, 'base64url')).toHaveLength(32);
    expect(Buffer.from(b.readToken, 'base64url')).toHaveLength(32);
  });

  it('records start and stop in the audit log', async () => {
    const dataDir = newDataDir();
    const d = await start(dataDir);
    await d.shutdown();
    daemons.length = 0;
    const again = await start(dataDir);
    const actions = again.audit.list().map((e) => e.action);
    expect(actions.slice(0, 3)).toEqual(['daemon_start', 'daemon_stop', 'daemon_start']);
  });

  it('a second process on the same data dir gets exit 3 / already_running', async () => {
    const dataDir = newDataDir();
    const d = await start(dataDir);
    const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-daemon.ts');
    const repoRoot = path.resolve(path.dirname(fixture), '..', '..', '..', '..');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', fixture, '--data-dir', dataDir], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    children.push(child);
    let out = '';
    child.stdout.on('data', (b) => (out += b));
    const code = await new Promise<number | null>((r) => child.once('exit', r));
    expect(code).toBe(3);
    expect(JSON.parse(out.trim())).toEqual({ type: 'already_running', pid: process.pid });
  }, 30_000);

  it('lock is held against a separate connection in the same process, and freed on release', async () => {
    const dataDir = newDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const a = acquireLock(dataDir);
    expect('release' in a).toBe(true);
    expect('heldBy' in acquireLock(dataDir)).toBe(true);
    if ('release' in a) {
      a.release();
      a.release(); // idempotent
    }
    const b = acquireLock(dataDir);
    expect('release' in b).toBe(true);
    if ('release' in b) b.release();
  });

  it('readRuntimeFile ignores malformed files and files of dead processes', async () => {
    const dataDir = newDataDir();
    fs.mkdirSync(path.join(dataDir, 'run'), { recursive: true });
    const file = path.join(dataDir, 'run', 'daemon.json');
    fs.writeFileSync(file, '{"pid":"x"}');
    expect(readRuntimeFile(dataDir)).toBeUndefined();
    fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, port: 1, readToken: 't', nodeId: 'n', startedAt: 1, protocolVersion: 3 }));
    expect(readRuntimeFile(dataDir)).toBeUndefined();
    // Old (v1) shape with a 'token' field is not accepted either.
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: 1, token: 't', nodeId: 'n', startedAt: 1, protocolVersion: 1 }));
    expect(readRuntimeFile(dataDir)).toBeUndefined();
  });

  it('refuses sessions whose projectRoot contains the data dir', async () => {
    const dataDir = newDataDir();
    const d = await start(dataDir);
    const c = await connect(d.port, d.controlToken);
    try {
      const parent = path.dirname(dataDir);
      await expect(
        c.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: parent, title: 'T' } }),
      ).rejects.toThrow(/Jarbas data/);
      const proj = path.join(parent, 'proj');
      fs.mkdirSync(proj);
      const ok = (await c.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: proj, title: 'T' } })) as SessionInfo;
      expect(ok.status).toBe('running');
    } finally {
      c.close();
    }
  });

  it('removes a stale runtime file as soon as it holds the lock', async () => {
    const dataDir = newDataDir();
    const proj = path.join(path.dirname(dataDir), 'proj');
    fs.mkdirSync(proj);
    const first = await start(dataDir);
    await first.manager.spawn({ kind: 'pty', preset: 'shell', projectRoot: proj, title: 'T' }, { actor: 'user' });
    await first.shutdown();
    daemons.length = 0;

    // A stale file whose pid is alive (pid reuse) would otherwise point clients at a dead port during startup.
    const stale: RuntimeInfo = { pid: process.pid, port: 1, readToken: 'stale', nodeId: 'local', startedAt: 1, protocolVersion: 3 };
    fs.writeFileSync(path.join(dataDir, 'run', 'daemon.json'), JSON.stringify(stale));
    const seenDuringStartup: Array<RuntimeInfo | undefined> = [];
    const real = new FakeAdapterFactory();
    const probe: AdapterFactory = {
      create: (info) => {
        seenDuringStartup.push(readRuntimeFile(dataDir));
        return real.create(info);
      },
    };
    const d = await startDaemon({ dataDir, factories: { pty: probe } });
    daemons.push(d);
    expect(seenDuringStartup).toEqual([undefined]);
    expect(readRuntimeFile(dataDir)?.port).toBe(d.port);
  });

  it('cleanupSync (the deadline/failure path) drops the runtime file and the lock without waiting for shutdown, once', async () => {
    const dataDir = newDataDir();
    const d = await start(dataDir);
    expect(fs.existsSync(path.join(dataDir, 'run', 'daemon.json'))).toBe(true);
    d.cleanupSync();
    expect(fs.existsSync(path.join(dataDir, 'run', 'daemon.json'))).toBe(false);
    // the lock is free: a new instance can take the data dir (the old process is on its way out)
    const probe = acquireLock(dataDir);
    expect('release' in probe).toBe(true);
    if ('release' in probe) probe.release();
    d.cleanupSync(); // idempotent
    await d.shutdown(); // and a late graceful shutdown still completes
    daemons.length = 0;
  });

  it('after a hard kill (dead pid, daemon.json and a lock journal left behind) the next start cleans up and runs', async () => {
    const dataDir = newDataDir();
    const first = await start(dataDir);
    await first.shutdown();
    daemons.length = 0;
    const dead = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    await new Promise<void>((r) => dead.once('exit', () => r()));
    const stale: RuntimeInfo = { pid: dead.pid!, port: 1, readToken: 'stale', nodeId: 'local', startedAt: 1, protocolVersion: 3 };
    fs.writeFileSync(path.join(dataDir, 'run', 'daemon.json'), JSON.stringify(stale));
    fs.writeFileSync(path.join(dataDir, 'run', 'daemon.lock.db-journal'), 'junk from a killed process');
    expect(readRuntimeFile(dataDir)).toBeUndefined(); // a dead pid is never reported as a running daemon
    const d = await start(dataDir);
    expect(readRuntimeFile(dataDir)).toMatchObject({ pid: process.pid, port: d.port });
  });

  it('builds factories from the hook context and knows the hook URL before rehydrating sessions', async () => {
    const dataDir = newDataDir();
    const proj = path.join(path.dirname(dataDir), 'proj');
    fs.mkdirSync(proj);
    const first = await start(dataDir);
    await first.manager.spawn({ kind: 'pty', preset: 'shell', projectRoot: proj, title: 'T' }, { actor: 'user' });
    await first.shutdown();
    daemons.length = 0;

    const real = new FakeAdapterFactory();
    const seen: Array<{ hookUrl: string; dataDir: string; hooks: unknown }> = [];
    const d = await startDaemon({
      dataDir,
      factories: (ctx) => ({
        pty: {
          create: (info) => {
            // Called during rehydrate: a resumed Claude session needs the hook URL right here.
            seen.push({ hookUrl: ctx.hookUrl(), dataDir: ctx.dataDir, hooks: ctx.hooks });
            return real.create(info);
          },
        },
      }),
    });
    daemons.push(d);
    expect(seen).toEqual([{ hookUrl: `http://127.0.0.1:${d.port}`, dataDir, hooks: d.hooks }]);
    expect(d.hookEndpoint.url()).toBe(`http://127.0.0.1:${d.port}`);
  });

  it('recovers from a garbage lock file', async () => {
    const dataDir = newDataDir();
    const run = path.join(dataDir, 'run');
    fs.mkdirSync(run, { recursive: true });
    fs.writeFileSync(path.join(run, 'daemon.lock.db'), 'this is not a sqlite database'.repeat(200));
    fs.writeFileSync(path.join(run, 'daemon.lock.db-journal'), 'garbage journal');
    const lock = acquireLock(dataDir);
    expect('release' in lock).toBe(true);
    expect('heldBy' in acquireLock(dataDir)).toBe(true);
    if ('release' in lock) lock.release();
  });
});

describe('claude session files', () => {
  it('deletes <dataDir>/sessions/<id>/ when a claude session goes terminal, and keeps it across shutdown', async () => {
    const dataDir = newDataDir();
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-daemon-proj-'));
    dirs.push(project);
    const d = await start(dataDir);
    const spawnClaude = async () => {
      const s = await d.manager.spawn({ kind: 'pty', preset: 'claude', projectRoot: project, title: 'c' }, { actor: 'user' });
      const dir = path.join(dataDir, 'sessions', s.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'claude-settings.json'), '{}');
      return { s, dir };
    };
    const a = await spawnClaude();
    await d.manager.stop(a.s.id, 'bye', 'user');
    expect(fs.existsSync(a.dir)).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'sessions'))).toBe(true);

    const shell = await d.manager.spawn({ kind: 'pty', preset: 'shell', projectRoot: project, title: 's' }, { actor: 'user' });
    const shellDir = path.join(dataDir, 'sessions', shell.id);
    fs.mkdirSync(shellDir, { recursive: true });
    await d.manager.stop(shell.id, 'bye', 'user');
    expect(fs.existsSync(shellDir)).toBe(true); // only claude sessions own that directory

    const b = await spawnClaude();
    await d.shutdown();
    daemons.length = 0;
    expect(fs.existsSync(b.dir)).toBe(true); // still resumable
  });
});

describe('external index lifecycle (Item 0)', () => {
  it('no timer survives shutdown with the index on', async () => {
    const dataDir = newDataDir();
    const home = path.join(path.dirname(dataDir), 'home');
    fs.mkdirSync(home, { recursive: true });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const d = await startDaemon({ dataDir, factories: { pty: new FakeAdapterFactory() }, external: { homeDir: home, resumable: { claude: true, codex: true } } });
      daemons.push(d);
      const c = await connect(d.port, d.controlToken);
      const s = (await c.request({ type: 'set_external_index', mode: 'all' })) as { mode: string };
      expect(s.mode).toBe('all');
      c.close();
      const during = vi.getTimerCount();
      expect(during).toBeGreaterThan(0); // the stall timer and the index's interval
      await d.shutdown();
      daemons.length = 0;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('health', () => {
  it('reports the size on disk of the daemon log, rotated copies included (other files are not counted)', async () => {
    const dataDir = newDataDir();
    const logs = path.join(dataDir, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'jarbasd.log'), 'x'.repeat(100));
    fs.writeFileSync(path.join(logs, 'jarbasd.3.log'), 'x'.repeat(20));
    fs.writeFileSync(path.join(logs, 'desktop.log'), 'x'.repeat(999));
    const d = await start(dataDir);
    const c = await connect(d.port, d.readToken);
    expect(await c.request({ type: 'health' })).toMatchObject({ logBytes: 120 });
    c.close();
  });
});
