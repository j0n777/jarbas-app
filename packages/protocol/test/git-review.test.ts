import { describe, expect, it } from 'vitest';
import { ClientMessage, GIT_COMMIT_MESSAGE_MAX, GIT_PATHS_MAX, GitCard, GitDiff, GitDiffFile, GitFile, GitStatus, ServerMessage } from '../src/index';

const ok = (m: object) => ClientMessage.safeParse({ reqId: 'r', ...m }).success;

describe('hide reason on GitFile / GitDiffFile (additive)', () => {
  const file = { path: 'a', staged: false, unstaged: true, untracked: false, kind: 'M', added: 1, removed: 0, binary: false, secret: true };
  it('accepts name, content and link; a file without a reason still parses (an older daemon); anything else is refused', () => {
    for (const hidden of ['name', 'content', 'link']) expect(GitFile.safeParse({ ...file, hidden }).success, hidden).toBe(true);
    expect(GitFile.safeParse(file).success).toBe(true);
    for (const bad of ['', 'other', 1, null]) expect(GitFile.safeParse({ ...file, hidden: bad }).success, String(bad)).toBe(false);
    const d = { path: 'a', diff: '', binary: false, secret: true, truncated: false, omitted: false };
    expect(GitDiffFile.safeParse({ ...d, hidden: 'content' }).success).toBe(true);
    expect(GitDiffFile.safeParse({ ...d, hidden: 'x' }).success).toBe(false);
  });
});

describe('git_proposal push (the brain proposes a commit message; control clients only)', () => {
  it('is strict and bounded: a session id and a message of 1..2000 characters, nothing else', () => {
    const p = (m: object) => ServerMessage.safeParse(m).success;
    expect(p({ type: 'git_proposal', sessionId: 's1', message: 'feat: x' })).toBe(true);
    expect(p({ type: 'git_proposal', sessionId: 's1', message: 'x'.repeat(2000) })).toBe(true);
    for (const bad of [
      { type: 'git_proposal', sessionId: 's1', message: '' },
      { type: 'git_proposal', sessionId: 's1', message: 'x'.repeat(2001) },
      { type: 'git_proposal', sessionId: '', message: 'x' },
      { type: 'git_proposal', message: 'x' },
      { type: 'git_proposal', sessionId: 's1', message: 'x', commit: true },
    ])
      expect(p(bad), JSON.stringify(bad).slice(0, 60)).toBe(false);
  });
  it('is not something a client may send', () => {
    expect(ok({ type: 'git_proposal', sessionId: 's1', message: 'x' })).toBe(false);
  });
});

describe('git review messages (Fase 4)', () => {
  it('accepts the six requests in their plain form', () => {
    for (const m of [
      { type: 'git_status', sessionId: 's' },
      { type: 'git_diff', sessionId: 's' },
      { type: 'git_diff', sessionId: 's', paths: ['a.txt', '-rf', 'with space'] },
      { type: 'git_draft_message', sessionId: 's', paths: ['a.txt'] },
      { type: 'git_commit', sessionId: 's', message: 'feat: x\n\nbody "quoted" $(x)' },
      { type: 'git_commit', sessionId: 's', message: 'm', paths: ['a.txt'] },
      { type: 'git_push', sessionId: 's' },
      { type: 'git_push', sessionId: 's', cardId: 'abc', direto: true },
      { type: 'git_pr', sessionId: 's', title: 't', body: '' },
      { type: 'git_pr', sessionId: 's', title: 't', body: 'b', draft: true, cardId: 'abc' },
    ])
      expect(ok(m), JSON.stringify(m)).toBe(true);
  });

  it('refuses a missing or empty session, an empty message and a missing title', () => {
    for (const m of [
      { type: 'git_status' },
      { type: 'git_status', sessionId: '' },
      { type: 'git_commit', sessionId: 's', message: '' },
      { type: 'git_commit', sessionId: 's' },
      { type: 'git_pr', sessionId: 's', body: 'b' },
      { type: 'git_pr', sessionId: 's', title: '', body: 'b' },
    ])
      expect(ok(m), JSON.stringify(m)).toBe(false);
  });

  it('caps sizes: paths, one path, the message, the title and the body', () => {
    expect(ok({ type: 'git_diff', sessionId: 's', paths: Array.from({ length: GIT_PATHS_MAX }, (_, i) => `f${i}`) })).toBe(true);
    expect(ok({ type: 'git_diff', sessionId: 's', paths: Array.from({ length: GIT_PATHS_MAX + 1 }, (_, i) => `f${i}`) })).toBe(false);
    expect(ok({ type: 'git_diff', sessionId: 's', paths: [] })).toBe(false);
    expect(ok({ type: 'git_diff', sessionId: 's', paths: ['x'.repeat(1025)] })).toBe(false);
    expect(ok({ type: 'git_commit', sessionId: 's', message: 'x'.repeat(GIT_COMMIT_MESSAGE_MAX) })).toBe(true);
    expect(ok({ type: 'git_commit', sessionId: 's', message: 'x'.repeat(GIT_COMMIT_MESSAGE_MAX + 1) })).toBe(false);
    expect(ok({ type: 'git_pr', sessionId: 's', title: 'x'.repeat(257), body: '' })).toBe(false);
    expect(ok({ type: 'git_pr', sessionId: 's', title: 't', body: 'x'.repeat(20_001) })).toBe(false);
    expect(ok({ type: 'git_push', sessionId: 's', cardId: 'x'.repeat(65) })).toBe(false);
  });

  it('"direto" and "draft" only accept true (never a string or false)', () => {
    for (const bad of [false, 'true', 1, null]) {
      expect(ok({ type: 'git_push', sessionId: 's', direto: bad }), String(bad)).toBe(false);
      expect(ok({ type: 'git_pr', sessionId: 's', title: 't', body: '', draft: bad }), String(bad)).toBe(false);
    }
  });

  it('has no way to force, skip hooks, amend or choose the remote or the branch', () => {
    const push = ClientMessage.options.find((o) => o.shape.type.value === 'git_push')!;
    const commit = ClientMessage.options.find((o) => o.shape.type.value === 'git_commit')!;
    expect(Object.keys(push.shape).sort()).toEqual(['cardId', 'direto', 'reqId', 'sessionId', 'type']);
    expect(Object.keys(commit.shape).sort()).toEqual(['message', 'paths', 'reqId', 'sessionId', 'type']);
  });

  it('the answers parse', () => {
    expect(GitStatus.safeParse({ folder: '/p', isolated: false, branch: null, hasCommits: false, upstream: null, ahead: 0, behind: 0, defaultBranch: null, files: [], truncated: false, hasOrigin: false }).success).toBe(true);
    expect(GitDiff.safeParse({ files: [{ path: 'a', diff: '', binary: true, secret: false, truncated: false, omitted: false }], truncated: false }).success).toBe(true);
    expect(GitCard.safeParse({ cardId: 'c', action: 'push', branch: 'b', remote: 'r', base: null, commits: 1, direct: false, text: 't', expiresAt: 1 }).success).toBe(true);
    expect(GitCard.safeParse({ cardId: 'c', action: 'merge', branch: 'b', remote: 'r', base: null, commits: 1, direct: false, text: 't', expiresAt: 1 }).success).toBe(false);
  });
});
