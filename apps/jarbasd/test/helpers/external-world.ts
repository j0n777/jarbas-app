import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeClaudeProjectDir } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { vi } from 'vitest';
import { type DaemonOptions, type RunningDaemon, startDaemon } from '../../src/daemon';
import { ExternalSessions } from '../../src/external-sessions';
import { connect, type TestClient } from './client';

const made: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
export const line = (o: unknown) => `${JSON.stringify(o)}\n`;
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Removes every temp dir, closes every client and daemon this helper made (call from afterEach). */
export async function cleanup(): Promise<void> {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}

/** A fake home (never the real one) with helpers to add Claude / Codex session files. */
export function world(resumable = { claude: true, codex: true }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-world-'));
  made.push(base);
  const home = path.join(base, 'home');
  const data = path.join(base, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const add = (n: number, cwd: string, prompt = `pedido ${n}`, mtimeSec = 1_760_000_000 + n) => {
    fs.mkdirSync(cwd, { recursive: true });
    const dir = path.join(home, '.claude', 'projects', encodeClaudeProjectDir(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${uuid(n)}.jsonl`);
    fs.writeFileSync(file, line({ type: 'user', cwd, timestamp: '2026-10-01T12:00:01.000Z', message: { role: 'user', content: prompt } }) + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'RESPOSTA-SECRETA' }] } }));
    fs.utimesSync(file, mtimeSec, mtimeSec);
    return file;
  };
  const addCodex = (n: number, cwd: string, prompt = `pedido codex ${n}`, mtimeSec = 1_760_000_000 + n) => {
    fs.mkdirSync(cwd, { recursive: true });
    const dir = path.join(home, '.codex', 'sessions', '2026', '10', '02');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-10-02T09-00-00-${uuid(n)}.jsonl`);
    fs.writeFileSync(file, line({ type: 'session_meta', timestamp: '2026-10-02T09:00:00.000Z', payload: { id: uuid(n), cwd } }) + line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } }));
    fs.utimesSync(file, mtimeSec, mtimeSec);
    return file;
  };
  const sessions = new ExternalSessions({ homeDir: home, ignoredRoots: [data], resumable: () => resumable, log: vi.fn() });
  // a generous budget: file opens can be slow on a loaded machine (real-time antivirus); the budget tests pass their own
  const opts = (over = {}) => ({ budgetMs: 600_000, now: () => Date.now(), known: new Map(), maxRows: 20_000, ...over });
  return { base, home, data, add, addCodex, sessions, opts };
}

/** A real daemon over a world(): a control client connected, `auditOf(action)` for the audit rows, `read()` for a read-only client. */
export async function bootDaemon(
  over: Partial<DaemonOptions> = {},
  resumable = { claude: true, codex: true },
  adapter: ConstructorParameters<typeof FakeAdapterFactory>[0] = {},
) {
  const w = world(resumable);
  const factory = new FakeAdapterFactory({ silentState: true, ...adapter });
  const d = await startDaemon({ dataDir: w.data, factories: { pty: factory }, external: { homeDir: w.home, resumable }, ...over });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  const auditOf = (action: string) => d.audit.list(2000).filter((e) => e.action === action).map((e) => JSON.parse(e.detail) as Record<string, unknown>);
  return {
    ...w, d, ctl, factory, auditOf,
    read: async () => {
      const r = await connect(d.port, d.readToken);
      clients.push(r);
      return r;
    },
  };
}
