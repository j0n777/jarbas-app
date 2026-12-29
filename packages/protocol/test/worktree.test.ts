import { describe, expect, it } from 'vitest';
import { ClientMessage, PROTOCOL_VERSION, Project, SessionInfo, SessionSpec, SessionWorktree } from '../src/index';

const spec = { kind: 'pty', preset: 'gemini', projectRoot: '/p', title: 't' };
const info = { ...spec, id: 's', nodeId: 'n', role: 'worker', status: 'running', createdAt: 1, updatedAt: 1 };

describe('ramo isolado (additive)', () => {
  it('keeps the protocol version: only optional fields and one new control message were added', () => {
    expect(PROTOCOL_VERSION).toBe(9);
  });

  it('SessionSpec.isolate is optional and only accepts true', () => {
    expect(SessionSpec.safeParse(spec).success).toBe(true);
    expect(SessionSpec.safeParse({ ...spec, isolate: true }).success).toBe(true);
    for (const bad of [false, 'true', 1, null]) expect(SessionSpec.safeParse({ ...spec, isolate: bad }).success, String(bad)).toBe(false);
  });

  it('presets are a plain slug: gemini and antigravity pass, hostile ones do not', () => {
    for (const preset of ['gemini', 'antigravity']) expect(SessionSpec.safeParse({ ...spec, preset }).success).toBe(true);
    for (const preset of ['--yolo', 'Gemini', 'a b', '']) expect(SessionSpec.safeParse({ ...spec, preset }).success, preset).toBe(false);
  });

  it('remove_worktree: apagarIgnorados only accepts true', () => {
    expect(ClientMessage.safeParse({ type: 'remove_worktree', reqId: 'r', sessionId: 's' }).success).toBe(true);
    expect(ClientMessage.safeParse({ type: 'remove_worktree', reqId: 'r', sessionId: 's', apagarIgnorados: true }).success).toBe(true);
    for (const bad of [false, 'true', 1, null]) expect(ClientMessage.safeParse({ type: 'remove_worktree', reqId: 'r', sessionId: 's', apagarIgnorados: bad }).success, String(bad)).toBe(false);
  });

  it('spawn_session carries isolate inside the spec', () => {
    const m = ClientMessage.parse({ type: 'spawn_session', reqId: 'r', spec: { ...spec, isolate: true } });
    expect(m.type === 'spawn_session' && m.spec.isolate).toBe(true);
  });

  it('SessionInfo never carries isolate, but may carry the worktree {path, branch}', () => {
    const parsed = SessionInfo.parse({ ...info, isolate: true, worktree: { path: '/d/worktrees/p/abc', branch: 'jarbas/t-abc' } });
    expect('isolate' in parsed).toBe(false);
    expect(parsed.worktree).toEqual({ path: '/d/worktrees/p/abc', branch: 'jarbas/t-abc' });
    expect(SessionInfo.parse(info).worktree).toBeUndefined();
    expect(SessionWorktree.safeParse({ path: '/x', branch: 'b', extra: 1 }).success).toBe(false);
    expect(SessionWorktree.safeParse({ path: '', branch: 'b' }).success).toBe(false);
  });

  it('Project.git is optional (an older daemon does not send it)', () => {
    const p = { root: 'r', displayRoot: 'R', realRoot: 'R', name: 'n', createdAt: 1 };
    expect(Project.safeParse(p).success).toBe(true);
    expect(Project.parse({ ...p, git: true }).git).toBe(true);
  });

  it('remove_worktree needs a session id', () => {
    expect(ClientMessage.safeParse({ type: 'remove_worktree', reqId: 'r', sessionId: 's' }).success).toBe(true);
    expect(ClientMessage.safeParse({ type: 'remove_worktree', reqId: 'r' }).success).toBe(false);
  });
});
