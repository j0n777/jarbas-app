import type { ServerMessage } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { initialState, reduceWithEffects } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';
import type { MainToRenderer } from '../../src/shared/ipc';
import { toolLabel } from '../../src/renderer/state/tool-labels';

const push = (msg: ServerMessage): MainToRenderer => ({ type: 'push', msg }) as MainToRenderer;
const open: UiState = { ...initialState, conn: 'open' };
const proposal = (sessionId: string, message: string) => push({ type: 'git_proposal', sessionId, message });

describe('git_proposal in the renderer state (the brain proposed a commit message)', () => {
  it('keeps the message by session (plain text, hidden characters dropped) and sends no request: nothing is committed', () => {
    const r = reduceWithEffects(open, { type: 'ui:at', at: 5, action: proposal('s1', 'feat: add x‮\u0007\n\n- a.ts') });
    expect(r.state.gitProposals.s1).toBe('feat: add x\n\n- a.ts');
    expect(r.state.gitProposals.s1).not.toContain('‮');
    expect(r.effects).toEqual([]);
  });

  it('a newer proposal for the same session replaces the older one; another session keeps its own', () => {
    let s = reduceWithEffects(open, { type: 'ui:at', at: 5, action: proposal('s1', 'first') }).state;
    s = reduceWithEffects(s, { type: 'ui:at', at: 6, action: proposal('s2', 'other') }).state;
    s = reduceWithEffects(s, { type: 'ui:at', at: 7, action: proposal('s1', 'second') }).state;
    expect(s.gitProposals).toEqual({ s1: 'second', s2: 'other' });
  });

  it('a proposal that is only controls is ignored; the map is bounded (the oldest go first)', () => {
    const blank = reduceWithEffects(open, { type: 'ui:at', at: 5, action: proposal('s1', '\u0007​ ') }).state;
    expect(blank.gitProposals).toEqual({});
    let s = open;
    for (let i = 0; i < 40; i++) s = reduceWithEffects(s, { type: 'ui:at', at: i, action: proposal(`s${i}`, `m${i}`) }).state;
    expect(Object.keys(s.gitProposals).length).toBeLessThanOrEqual(20);
    expect(s.gitProposals.s39).toBe('m39');
    expect(s.gitProposals.s0).toBeUndefined();
  });

  it('ui:git_proposal_clear drops the session\'s proposal (the panel used it)', () => {
    let s = reduceWithEffects(open, { type: 'ui:at', at: 5, action: proposal('s1', 'x') }).state;
    s = reduceWithEffects(s, { type: 'ui:git_proposal_clear', sessionId: 's1' }).state;
    expect(s.gitProposals).toEqual({});
  });

  it('a session that is closed or gone from the daemon list drops its stored proposal; the others stay (cap of 20 unchanged)', () => {
    const info = (id: string) => ({ id, preset: 'claude', projectRoot: 'C:/p', title: id, status: 'running', createdAt: 1, updatedAt: 1 }) as never;
    let s = reduceWithEffects(open, { type: 'ui:sessions_loaded', sessions: [info('s1'), info('s2'), info('s3')] }).state;
    for (const id of ['s1', 's2', 's3']) s = reduceWithEffects(s, { type: 'ui:at', at: 5, action: proposal(id, `m-${id}`) }).state;
    s = reduceWithEffects(s, { type: 'ui:close_session', sessionId: 's1' }).state;
    expect(Object.keys(s.gitProposals).sort()).toEqual(['s2', 's3']);
    // a re-list without s2 (deleted in the daemon) takes its proposal with it
    s = reduceWithEffects(s, { type: 'ui:sessions_loaded', sessions: [info('s3')] }).state;
    expect(s.gitProposals).toEqual({ s3: 'm-s3' });
    // closing a session the state does not hold still clears a leftover proposal
    s = reduceWithEffects(s, { type: 'ui:at', at: 6, action: proposal('ghost', 'x') }).state;
    s = reduceWithEffects(s, { type: 'ui:close_session', sessionId: 'ghost' }).state;
    expect(s.gitProposals.ghost).toBeUndefined();
  });

  it('has a friendly label for the two tools while they run', () => {
    expect(toolLabel('mcp__jarbas__ver_mudancas')).toMatch(/mudanças/);
    expect(toolLabel('mcp__jarbas__propor_commit')).toMatch(/commit/);
  });
});
