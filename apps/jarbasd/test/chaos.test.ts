import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { SessionInfo, StoredEvent } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { SHUTDOWN_DEADLINE_MS } from '../src/cli';
import { connect } from './helpers/client';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const fixture = path.join(here, 'fixtures', 'fake-daemon.ts');
const children: ChildProcess[] = [];
let base = '';

afterEach(async () => {
  const alive = children.splice(0).filter((c) => c.exitCode === null && c.signalCode === null);
  const gone = alive.map((c) => new Promise<void>((r) => c.once('exit', () => r())));
  for (const c of alive) c.kill('SIGKILL');
  await Promise.all(gone); // on Windows the killed daemon holds file handles until it is fully gone
  // maxRetries: Windows can keep the handles for a few ms after the process exits.
  if (base) fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

interface Ready { type: 'ready'; port: number; controlToken: string; readToken: string; nodeId: string; pid: number }

function launch(dataDir: string, opts: { captureStderr?: boolean; env?: Record<string, string>; args?: string[]; stdin?: 'ignore' | 'pipe' } = {}): Promise<{ child: ChildProcess; ready: Ready; stderr: () => string }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', fixture, '--data-dir', dataDir, ...(opts.args ?? [])], {
    cwd: repoRoot,
    env: { ...process.env, ...opts.env },
    stdio: [opts.stdin ?? 'ignore', 'pipe', opts.captureStderr ? 'pipe' : 'inherit'],
  });
  children.push(child);
  let err = '';
  child.stderr?.on('data', (b) => (err += b));
  const stderr = () => err;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('daemon did not become ready')), 45_000);
    readline.createInterface({ input: child.stdout! }).once('line', (line) => {
      clearTimeout(timer);
      const msg = JSON.parse(line) as Ready;
      if (msg.type !== 'ready') return reject(new Error(`unexpected: ${line}`));
      resolve({ child, ready: msg, stderr });
    });
    child.once('exit', (code) => reject(new Error(`daemon exited early with ${code}`)));
  });
}

const exited = (child: ChildProcess) => new Promise<void>((r) => child.once('exit', () => r()));

describe('chaos', () => {
  it('keeps every event and resumes sessions after the daemon is killed', async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-chaos-'));
    const dataDir = path.join(base, 'data');
    const projectRoot = path.join(base, 'proj'); // a sibling: a projectRoot containing the data dir is refused
    fs.mkdirSync(projectRoot);

    const first = await launch(dataDir);
    const c1 = await connect(first.ready.port, first.ready.controlToken);
    const info = (await c1.request({
      type: 'spawn_session',
      spec: { kind: 'pty', preset: 'shell', projectRoot, title: 'Chaos' },
    })) as SessionInfo;
    await c1.request({ type: 'send_input', sessionId: info.id, text: 'antes do crash' });
    await c1.waitFor((m) => m.type === 'event' && m.stored.event.type === 'output' && m.stored.event.text === 'echo: antes do crash');
    c1.close();

    const dead = exited(first.child);
    first.child.kill('SIGKILL');
    await dead;

    const second = await launch(dataDir);
    const c2 = await connect(second.ready.port, second.ready.controlToken);
    const sessions = (await c2.request({ type: 'list_sessions' })) as SessionInfo[];
    expect(sessions.find((s) => s.id === info.id)?.status).toBe('running');
    const { events: replay } = (await c2.request({ type: 'replay', sinceSeq: 0 })) as { events: StoredEvent[]; hasMore: boolean };
    const texts = replay.flatMap((e) => (e.event.type === 'output' ? [e.event.text] : []));
    expect(texts).toEqual(expect.arrayContaining(['antes do crash', 'echo: antes do crash', 'session resumed after daemon restart']));
    c2.close();
  });

  it('shuts down gracefully on a control shutdown message: exit 0, runtime file removed', async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-chaos-'));
    const dataDir = path.join(base, 'data');
    const { child, ready, stderr } = await launch(dataDir, { captureStderr: true });
    expect(ready.controlToken).not.toBe(ready.readToken);
    const runtimeFile = path.join(dataDir, 'run', 'daemon.json');
    expect(fs.existsSync(runtimeFile)).toBe(true);

    // The read token cannot stop the daemon.
    const reader = await connect(ready.port, ready.readToken);
    await expect(reader.request({ type: 'shutdown' })).rejects.toThrow('forbidden');
    reader.close();

    const code = new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
    const ctl = await connect(ready.port, ready.controlToken);
    await ctl.request({ type: 'shutdown' });
    expect(await code).toBe(0);
    expect(fs.existsSync(runtimeFile)).toBe(false);
    // The control credential never reaches the logs.
    expect(stderr()).not.toContain(ready.controlToken);
  }, 30_000);

  it('shuts down gracefully when stdin closes with --exit-on-stdin-close', async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-chaos-'));
    const { child } = await launch(path.join(base, 'data'), { args: ['--exit-on-stdin-close'], stdin: 'pipe' });
    const code = new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
    child.stdin?.end();
    expect(await code).toBe(0);
    expect(fs.existsSync(path.join(base, 'data', 'run', 'daemon.json'))).toBe(false);
  });

  it('only logs an unhandled rejection and keeps serving', async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-chaos-'));
    const { child, ready, stderr } = await launch(path.join(base, 'data'), { captureStderr: true, env: { JARBAS_TEST_STRAY_REJECTION: '1' } });
    const deadline = Date.now() + 10_000;
    while (!stderr().includes('unhandled rejection') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(stderr()).toContain('unhandled rejection');
    const c = await connect(ready.port, ready.readToken);
    expect(await c.request({ type: 'health' })).toMatchObject({ protocolVersion: 9 });
    c.close();
    expect(child.exitCode).toBeNull();
  }, 30_000);

  it('exits 1 when graceful shutdown exceeds the 8 s deadline, leaving no runtime file behind', async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-chaos-'));
    const projectRoot = path.join(base, 'proj');
    fs.mkdirSync(projectRoot);
    const { child, ready, stderr } = await launch(path.join(base, 'data'), { captureStderr: true, env: { JARBAS_TEST_HANG_STOP: '1' } });
    const c = await connect(ready.port, ready.controlToken);
    await c.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot, title: 'Hang' } });
    const code = new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
    const t0 = Date.now();
    await c.request({ type: 'shutdown' });
    expect(await code).toBe(1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(SHUTDOWN_DEADLINE_MS - 500);
    expect(stderr()).toContain('shutdown timed out');
    // the deadline path drops daemon.json and the lock itself (a SIGKILL'd daemon would have left them)
    expect(fs.existsSync(path.join(base, 'data', 'run', 'daemon.json'))).toBe(false);
  }, 40_000);
});
