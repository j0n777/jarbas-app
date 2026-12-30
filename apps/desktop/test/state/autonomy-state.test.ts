import type { AutonomyState } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import { autonomyActions } from '../../src/renderer/autonomy/actions';
import { effectiveLevel, sessionLevel, sessionMission, totalOverrides } from '../../src/renderer/autonomy/model';
import { LONG_RPC_MS, type Rpc } from '../../src/renderer/rpc';
import { initialState, reduce, reduceWithEffects } from '../../src/renderer/state/reducers';
import { Store } from '../../src/renderer/state/store';
import type { UiState } from '../../src/renderer/state/types';
import type { MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';

const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg }) as MainToRenderer;
const open: UiState = { ...initialState, conn: 'open' };
const state: AutonomyState = { global: 'perguntar', projects: { [String.raw`c:\proj`]: 'autonomo_total' } };
const project = { root: String.raw`c:\proj`, displayRoot: String.raw`C:\Proj`, realRoot: String.raw`C:\Proj`, name: 'proj', createdAt: 1 };

describe('autonomy in the renderer state', () => {
  it('keeps the mission approval and its counts from the push; the chip reads its own session only', () => {
    const pushed: AutonomyState = { ...state, mission: [project.root], missionCounts: { s1: { approved: 12, asked: 1 } }, missionDecider: { kind: 'claude' } };
    const s = reduce(open, push({ type: 'autonomy_update', state: pushed }));
    expect(s.autonomy).toEqual(pushed);
    expect(sessionMission(s, 's1')).toEqual({ approved: 12, asked: 1 });
    expect(sessionMission(s, 's2')).toBeUndefined();
    expect(sessionMission(s, '__proto__')).toBeUndefined();
    expect(sessionMission(open, 's1')).toBeUndefined();
  });

  it('a (re)connection also asks for the levels (last of the re-list)', () => {
    const { effects } = reduceWithEffects({ ...initialState, conn: 'connecting' }, { type: 'conn', state: 'open' });
    expect(effects.map((e) => e.type)).toContain('get_autonomy');
  });

  it('keeps the loaded state and the pushed one', () => {
    let s = reduce(open, { type: 'ui:autonomy_loaded', state });
    expect(s.autonomy).toEqual(state);
    s = reduce(s, push({ type: 'autonomy_update', state: { global: 'planejar', projects: {} } }));
    expect(s.autonomy).toEqual({ global: 'planejar', projects: {} });
  });

  it('the store parses the get_autonomy answer', () => {
    const sent: RendererToMainInput[] = [];
    const store = new Store((m) => void sent.push(m));
    store.handle({ type: 'conn', state: 'open' });
    const req = sent.find((x) => x.type === 'request' && x.req.type === 'get_autonomy');
    if (!req || req.type !== 'request') throw new Error('no get_autonomy request');
    store.handle({ type: 'response', id: req.id, ok: true, result: state });
    expect(store.getState().autonomy).toEqual(state);
  });

  it('a malformed get_autonomy answer is not kept, and is asked again', () => {
    const bad: unknown[] = [null, 'automatico', {}, { global: 'tudo', projects: {} }, { global: 'perguntar' }, { global: 'perguntar', projects: { p: 'tudo' } }, { global: 'perguntar', projects: [ 'planejar' ] }];
    for (const result of bad) {
      const sent: RendererToMainInput[] = [];
      const retries: (() => void)[] = [];
      const store = new Store((m) => void sent.push(m), { schedule: (fn) => (retries.push(fn), () => {}) });
      store.handle({ type: 'conn', state: 'open' });
      const asked = () => sent.filter((x) => x.type === 'request' && x.req.type === 'get_autonomy');
      const req = asked()[0];
      if (!req || req.type !== 'request') throw new Error('no get_autonomy request');
      store.handle({ type: 'response', id: req.id, ok: true, result });
      expect(store.getState().autonomy, JSON.stringify(result)).toBeUndefined();
      expect(retries).toHaveLength(1);
      retries[0]!();
      expect(asked()).toHaveLength(2);
    }
  });

  it('a brain request keeps its number and a sanitized risk', () => {
    const s = reduce(
      open,
      push({
        type: 'brain_request',
        request: { id: 'r', number: 7, action: 'send_to_session', sessionId: 's', summary: 'x', createdAt: 1, expiresAt: 2, risk: { kind: 'destructive', reasons: ['apaga\u001b[2J (rm)\u202e'] } },
      }),
    );
    expect(s.approvals[0]).toMatchObject({ number: 7, risk: { kind: 'destructive', reasons: ['apaga (rm)'] } });
  });

  it('a brain request keeps the risk sentences and the objective, sanitized to one line', () => {
    const s = reduce(
      open,
      push({
        type: 'brain_request',
        request: {
          id: 'r', number: 7, action: 'send_to_session', sessionId: 's', summary: 'x', createdAt: 1, expiresAt: 2,
          risk: { kind: 'destructive', reasons: ['x'], does: 'Apaga `dist`\u001b[2J, sem lixeira.', may: 'Se perde‮.' },
          objetivo: 'limpar\nbuild\u001b[31m',
        },
      }),
    );
    const r = s.approvals[0]!;
    expect(r.risk?.does).toBe('Apaga `dist`, sem lixeira.');
    expect(r.risk?.may).toBe('Se perde.');
    expect(r.objetivo).not.toMatch(/[\u0000-\u001f‮]/);
    expect(r.objetivo?.startsWith('limpar')).toBe(true);
    // an empty objective after sanitizing is dropped
    const empty = reduce(open, push({ type: 'brain_request', request: { id: 'r2', action: 'send_to_session', sessionId: 's', summary: 'x', createdAt: 1, expiresAt: 2, objetivo: '\u001b[2J' } }));
    expect(empty.approvals[0]?.objetivo).toBeUndefined();
  });
});

describe('autonomy model', () => {
  it('a project override wins over the global default', () => {
    expect(effectiveLevel(state, String.raw`c:\proj`)).toBe('autonomo_total');
    expect(effectiveLevel(state, String.raw`c:\outro`)).toBe('perguntar');
    expect(effectiveLevel(state, null)).toBe('perguntar');
    expect(effectiveLevel({ global: 'planejar', projects: {} }, '__proto__')).toBe('planejar');
  });

  it("a session takes its project's level (root matched without case), else the global default; nothing before the first list", () => {
    const ui = { autonomy: state, projects: [project] };
    for (const windows of [true, false]) {
      expect(sessionLevel(ui, { projectRoot: String.raw`C:\Proj` }, windows)).toBe('autonomo_total');
      expect(sessionLevel(ui, { projectRoot: String.raw`C:\Outro` }, windows)).toBe('perguntar');
    }
    expect(sessionLevel(ui, { projectRoot: String.raw`c:/PROJ/` }, true)).toBe('autonomo_total');
    expect(sessionLevel({ autonomy: undefined, projects: [project] }, { projectRoot: String.raw`C:\Proj` })).toBeUndefined();
  });

  it('a window bar shows the session rule: a subfolder is capped by the global default, a nested follower by its outer project (final review I1)', () => {
    const outer = { root: String.raw`c:\w\b`, displayRoot: String.raw`C:\W\B`, realRoot: String.raw`C:\W\B`, name: 'b', createdAt: 1 };
    const inner = { root: String.raw`c:\w\b\a`, displayRoot: String.raw`C:\W\B\A`, realRoot: String.raw`C:\W\B\A`, name: 'a', createdAt: 2 };
    const capped = { autonomy: { global: 'perguntar', projects: { [outer.root]: 'autonomo_total' } } as AutonomyState, projects: [outer] };
    expect(sessionLevel(capped, { projectRoot: String.raw`C:\W\B` }, true)).toBe('autonomo_total');
    expect(sessionLevel(capped, { projectRoot: String.raw`C:\W\B\pkg` }, true)).toBe('perguntar');
    const nested = { autonomy: { global: 'autonomo_total', projects: { [outer.root]: 'perguntar' } } as AutonomyState, projects: [outer, inner] };
    expect(sessionLevel(nested, { projectRoot: String.raw`C:\W\B\A` }, true)).toBe('perguntar');
    expect(sessionLevel(nested, { projectRoot: 'c:/w/b/a/src' }, true)).toBe('perguntar');
  });

  it('counts the projects with their own "autônomo total"', () => {
    expect(totalOverrides(state)).toBe(1);
    expect(totalOverrides({ global: 'autonomo_total', projects: { a: 'perguntar' } })).toBe(0);
  });
});

describe('autonomyActions', () => {
  it('sends set_autonomy (acknowledgeRisk only when true) with the long timeout and validates the answer', async () => {
    const request = vi.fn(async () => state);
    const rpc = { request, pickFolder: async () => undefined, dispose: () => {} } as unknown as Rpc;
    await expect(autonomyActions(rpc).set(String.raw`c:\proj`, 'autonomo_total', true)).resolves.toEqual(state);
    expect(request).toHaveBeenLastCalledWith({ type: 'set_autonomy', projectRoot: String.raw`c:\proj`, level: 'autonomo_total', acknowledgeRisk: true }, LONG_RPC_MS);
    await autonomyActions(rpc).set(null, 'planejar', false);
    expect(request).toHaveBeenLastCalledWith({ type: 'set_autonomy', projectRoot: null, level: 'planejar' }, LONG_RPC_MS);
    request.mockResolvedValueOnce({ global: 'tudo' } as never);
    await expect(autonomyActions(rpc).set(null, 'planejar', false)).rejects.toThrow();
  });
});

describe('autonomyActions.setMission', () => {
  it('sends set_mission_decider (null = automatic)', async () => {
    const request = vi.fn(async () => state);
    const rpc = { request, pickFolder: async () => undefined, dispose: () => {} } as unknown as Rpc;
    await autonomyActions(rpc).setDecider({ kind: 'hermes', profile: 'default' });
    expect(request).toHaveBeenLastCalledWith({ type: 'set_mission_decider', decider: { kind: 'hermes', profile: 'default' } });
    await autonomyActions(rpc).setDecider(null);
    expect(request).toHaveBeenLastCalledWith({ type: 'set_mission_decider', decider: null });
  });

  it('sends set_mission_approval and validates the answer', async () => {
    const request = vi.fn(async () => state);
    const rpc = { request, pickFolder: async () => undefined, dispose: () => {} } as unknown as Rpc;
    await expect(autonomyActions(rpc).setMission(project.root, true)).resolves.toEqual(state);
    expect(request).toHaveBeenLastCalledWith({ type: 'set_mission_approval', projectRoot: project.root, enabled: true });
    request.mockResolvedValueOnce({ global: 'tudo' } as never);
    await expect(autonomyActions(rpc).setMission(project.root, false)).rejects.toThrow();
  });
});
