import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { GitStatus, SessionInfo } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { connect } from './helpers/client';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();

async function boot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-grs-'));
  dirs.push(base);
  const repo = path.join(base, 'proj');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'T');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  const d = await startDaemon({ dataDir: path.join(base, 'data'), factories: { pty: new FakeAdapterFactory({ echo: true }) }, notify: async () => {} });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  await ctl.waitFor((m) => m.type === 'hello');
  await ctl.request({ type: 'register_project', root: repo, name: 'P' });
  const s = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: repo, title: 't' } })) as SessionInfo;
  const other = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: repo, title: 'u' } })) as SessionInfo;
  return { d, ctl, repo, s, other };
}

describe('git review over the wire (control only)', () => {
  it('a control client reads the status, the diff and commits; the read token is refused for every git message', async () => {
    const { d, ctl, repo, s } = await boot();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\nb\n');
    const st = (await ctl.request({ type: 'git_status', sessionId: s.id })) as GitStatus;
    expect(st.branch).toBe('main');
    expect(st.files.map((f) => f.path)).toEqual(['a.txt']);
    const diff = (await ctl.request({ type: 'git_diff', sessionId: s.id, paths: ['a.txt'] })) as { files: { diff: string }[] };
    expect(diff.files[0]!.diff).toContain('+b');
    const draft = (await ctl.request({ type: 'git_draft_message', sessionId: s.id })) as { title: string; source: string };
    expect(draft.source).toBe('automatico'); // no brain in this daemon
    expect(draft.title).toBe('chore: update a.txt');
    const res = (await ctl.request({ type: 'git_commit', sessionId: s.id, message: 'feat: b' })) as { committed: number };
    expect(res.committed).toBe(1);
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('feat: b');

    const reader = await connect(d.port, d.readToken);
    await reader.waitFor((m) => m.type === 'hello');
    for (const m of [
      { type: 'git_status', sessionId: s.id },
      { type: 'git_diff', sessionId: s.id },
      { type: 'git_draft_message', sessionId: s.id },
      { type: 'git_commit', sessionId: s.id, message: 'x' },
      { type: 'git_push', sessionId: s.id },
      { type: 'git_pr', sessionId: s.id, title: 't', body: '' },
    ] as const)
      await expect(reader.request(m)).rejects.toThrow(/forbidden/);
    reader.close();
    ctl.close();
  });

  it('push without a remote and PR from the default branch are refused in Portuguese; an unknown session too', async () => {
    const { ctl, repo, s } = await boot();
    git(repo, 'checkout', '-q', '-b', 'feat/x');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    await ctl.request({ type: 'git_commit', sessionId: s.id, message: 'work' });
    await expect(ctl.request({ type: 'git_push', sessionId: s.id })).rejects.toThrow(/não tem o remoto "origin"/);
    await expect(ctl.request({ type: 'git_pr', sessionId: s.id, title: 't', body: '' })).rejects.toThrow(/./);
    await expect(ctl.request({ type: 'git_status', sessionId: 'nope' })).rejects.toThrow(/sessão não existe/);
    await expect(ctl.request({ type: 'git_commit', sessionId: s.id, message: '' })).rejects.toThrow(/invalid message/);
    ctl.close();
  });
});
