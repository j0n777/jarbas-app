import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { ServerMessage, SessionInfo, StoredEvent } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { connect } from './helpers/client';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const fixture = path.join(here, 'fixtures', 'pty-daemon.ts');
const children: ChildProcess[] = [];
const orphanPids: number[] = [];
let base = '';

afterEach(async () => {
  const alive = children.splice(0).filter((c) => c.exitCode === null && c.signalCode === null);
  const gone = alive.map((c) => new Promise<void>((r) => c.once('exit', () => r())));
  for (const c of alive) c.kill('SIGKILL');
  await Promise.all(gone);
  // Known limitation: a SIGKILLed daemon cannot kill its pty trees; clean them up here.
  for (const pid of orphanPids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
  if (base) fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  base = '';
});

interface Ready { type: 'ready'; port: number; controlToken: string; readToken: string; nodeId: string; pid: number }

function launch(dataDir: string): Promise<{ child: ChildProcess; ready: Ready }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', fixture, '--data-dir', dataDir], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('daemon did not become ready')), 45_000);
    readline.createInterface({ input: child.stdout! }).once('line', (line) => {
      clearTimeout(timer);
      const msg = JSON.parse(line) as Ready;
      if (msg.type !== 'ready') return reject(new Error(`unexpected: ${line}`));
      resolve({ child, ready: msg });
    });
    child.once('exit', (code) => reject(new Error(`daemon exited early with ${code}`)));
  });
}

// ConPTY may inject ANSI escape sequences; strip them before matching.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

const outputOf = (messages: ServerMessage[], sessionId: string) =>
  messages
    .flatMap((m) => (m.type === 'event' && m.stored.sessionId === sessionId && m.stored.event.type === 'output' ? [m.stored.event.text] : []))
    .join('')
    .replace(ANSI, '');

function setup() {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-pty-e2e-'));
  const dataDir = path.join(base, 'data');
  const projectRoot = path.join(base, 'proj'); // a sibling: a projectRoot containing the data dir is refused
  fs.mkdirSync(projectRoot);
  return { dataDir, projectRoot };
}

describe('jarbasd with a real pty', () => {
  it('runs an interactive pty session end to end and shuts down cleanly', async () => {
    const { dataDir, projectRoot } = setup();
    const { child, ready } = await launch(dataDir);
    const c = await connect(ready.port, ready.controlToken);

    await c.request({ type: 'register_project', root: projectRoot, name: 'proj' });
    const info = (await c.request({
      type: 'spawn_session',
      spec: { kind: 'pty', preset: 'node-echo', projectRoot, title: 'E2E' },
    })) as SessionInfo;
    expect(info.status).toBe('running');

    await c.waitFor(() => outputOf(c.messages, info.id).includes('pronto>'), 15_000);
    await c.request({ type: 'send_input', sessionId: info.id, text: 'oi' });
    await c.waitFor(() => outputOf(c.messages, info.id).includes('eco:oi'), 15_000);

    await c.request({ type: 'send_keys', sessionId: info.id, data: '\u0003' });
    await c.waitFor(
      (m) => m.type === 'event' && m.stored.sessionId === info.id && (m.stored.event.type === 'done' || m.stored.event.type === 'error'),
      15_000,
    );

    const code = new Promise<number | null>((r) => child.once('exit', (x) => r(x)));
    await c.request({ type: 'shutdown' });
    expect(await code).toBe(0);
  }, 60_000);

  it('a pty session alive when the daemon is SIGKILLed comes back stopped / not_resumable', async () => {
    const { dataDir, projectRoot } = setup();
    const first = await launch(dataDir);
    const c1 = await connect(first.ready.port, first.ready.controlToken);
    await c1.request({ type: 'register_project', root: projectRoot, name: 'proj' });
    const info = (await c1.request({
      type: 'spawn_session',
      spec: { kind: 'pty', preset: 'node-echo', projectRoot, title: 'Kill' },
    })) as SessionInfo;
    await c1.waitFor(() => outputOf(c1.messages, info.id).includes('pronto>'), 15_000);
    const ptyPid = Number(/pid=(\d+)/.exec(outputOf(c1.messages, info.id))?.[1]);
    expect(ptyPid).toBeGreaterThan(0);
    orphanPids.push(ptyPid);
    c1.close();

    // Known limitation (documented): on SIGKILL the daemon cannot kill the pty tree, so the child may
    // survive as an orphan. Only the persisted state is asserted; graceful stop goes through `shutdown`.
    const dead = new Promise<void>((r) => first.child.once('exit', () => r()));
    first.child.kill('SIGKILL');
    await dead;

    const second = await launch(dataDir);
    const c2 = await connect(second.ready.port, second.ready.controlToken);
    const sessions = (await c2.request({ type: 'list_sessions' })) as SessionInfo[];
    expect(sessions.find((s) => s.id === info.id)?.status).toBe('stopped');
    const { events } = (await c2.request({ type: 'replay', sinceSeq: 0 })) as { events: StoredEvent[] };
    expect(events.some((e) => e.sessionId === info.id && e.event.type === 'error' && e.event.code === 'not_resumable')).toBe(true);

    const code = new Promise<number | null>((r) => second.child.once('exit', (x) => r(x)));
    await c2.request({ type: 'shutdown' });
    expect(await code).toBe(0);
  }, 60_000);
});
