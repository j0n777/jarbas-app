import os from 'node:os';
import path from 'node:path';
import type { AutonomyLevel } from '@jarbas/protocol';
import { normalizeRoot } from '@jarbas/core';
import { describe, expect, it, vi } from 'vitest';
import { MissionService } from '../src/mission-service';

const P = path.join(os.tmpdir(), 'jarbas-missao');
const root = normalizeRoot(P);
const req = (over = {}) => ({ sessionId: 's1', projectRoot: P, mission: ['roda os testes'], command: 'pnpm test', ...over });
const live = () => new AbortController().signal;

function make(reviewer: ((state: string) => Promise<string>) | undefined, over: Partial<ConstructorParameters<typeof MissionService>[0]> = {}) {
  const kv = new Map<string, string>();
  let count = 0;
  let level: AutonomyLevel = 'automatico';
  const projects = [{ root, realRoot: P }];
  const audit = vi.fn();
  const service = new MissionService({
    store: { get: (k) => kv.get(k), set: (k, v) => void (v === undefined ? kv.delete(k) : kv.set(k, v)) },
    projects: { list: () => projects },
    level: () => level,
    reviewer: () => reviewer,
    workDir: () => os.tmpdir(),
    counter: { count: () => count, add: () => void count++ },
    audit,
    changed: () => {},
    log: () => {},
    ...over,
  });
  return { service, kv, audit, projects, calls: () => count, setLevel: (l: AutonomyLevel) => (level = l) };
}

describe('MissionService', () => {
  it('is off until the user turns it on, only for a registered project, never in "planejar"', async () => {
    const m = make(async () => '{"serve":"sim"}');
    expect(await m.service.review(req(), live())).toBe('ask');
    expect(m.calls()).toBe(0);
    expect(() => m.service.set(path.join(P, 'sub'), true)).toThrow('projeto não registrado');
    m.service.set(P, true);
    expect(await m.service.review(req(), live())).toBe('allow');
    expect(m.service.isOn(path.join(P, 'sub'))).toBe(false);
    m.setLevel('planejar');
    expect(await m.service.review(req({ command: 'pnpm lint' }), live())).toBe('ask');
  });

  it.each([
    ['nao', async () => '{"serve":"nao"}'],
    ['incerto', async () => '{"serve":"incerto"}'],
    ['garbage', async () => 'sim'],
    ['a failure', async () => { throw new Error('x'); }],
    ['a timeout', () => new Promise<string>(() => {})],
    ['no reviewer', undefined],
  ])('%s: the user decides', async (_n, reviewer) => {
    const m = make(reviewer as never, { timeoutMs: 20 });
    m.service.set(P, true);
    expect(await m.service.review(req(), live())).toBe('ask');
  });

  it('a search already checked against the disk needs only the switch, not a judgement', async () => {
    const m = make(async () => '{"serve":"nao"}');
    expect(await m.service.review(req({ command: 'Grep', search: true }), live())).toBe('ask');
    m.service.set(P, true);
    expect(await m.service.review(req({ command: 'Grep', search: true }), live())).toBe('allow');
    expect(m.calls()).toBe(0);
  });

  it('Hermes decides when it is installed or chosen, with its profile; its failure is a card, never a second opinion from Claude', async () => {
    const claude = vi.fn(async () => '{"serve":"sim"}');
    const judge = vi.fn(async () => '{"serve":"sim"}');
    const m = make(claude, { hermes: { installed: async () => true, judge } });
    m.service.set(P, true);
    expect(await m.service.review(req(), live())).toBe('allow');
    expect(judge.mock.calls[0]).toMatchObject(['default', expect.stringContaining('roda os testes'), { timeoutMs: 60_000 }]);
    m.service.setDecider({ kind: 'hermes', profile: 'chefe' });
    expect(m.service.state().missionDecider).toEqual({ kind: 'hermes', profile: 'chefe' });
    judge.mockRejectedValueOnce(new Error('x'));
    expect(await m.service.review(req(), live())).toBe('ask');
    expect((judge.mock.lastCall as unknown[])[0]).toBe('chefe');
    expect(claude).not.toHaveBeenCalled();
    m.service.setDecider({ kind: 'claude' });
    expect(await m.service.review(req(), live())).toBe('allow');
    expect(claude).toHaveBeenCalledOnce();
    m.service.setDecider(undefined);
    expect(m.service.state()).not.toHaveProperty('missionDecider');
  });

  it('without Hermes: automatic is Claude, and a chosen Hermes means a card', async () => {
    const m = make(async () => '{"serve":"sim"}');
    m.service.set(P, true);
    expect(await m.service.review(req(), live())).toBe('allow');
    m.service.setDecider({ kind: 'hermes', profile: 'default' });
    expect(await m.service.review(req({ command: 'pnpm lint' }), live())).toBe('ask');
  });

  it('no mission: the reviewer is not even called', async () => {
    const m = make(async () => '{"serve":"sim"}');
    m.service.set(P, true);
    expect(await m.service.review(req({ mission: [] }), live())).toBe('ask');
    expect(m.calls()).toBe(0);
  });

  it('turned off, or the hook gone, while the reviewer was reading: asks', async () => {
    let release: ((v: string) => void) | undefined;
    const m = make(() => new Promise((r) => (release = r)));
    m.service.set(P, true);
    const p = m.service.review(req(), live());
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    m.service.set(P, false);
    release!('{"serve":"sim"}');
    expect(await p).toBe('ask');
    m.service.set(P, true);
    const gone = new AbortController();
    const q = m.service.review(req(), gone.signal);
    gone.abort();
    expect(await q).toBe('ask');
  });

  it('the same line is reviewed once per mission; a refusal is never remembered; the daily cap holds', async () => {
    const m = make(async () => '{"serve":"sim"}', { maxPerDay: 2 });
    m.service.set(P, true);
    await m.service.review(req(), live());
    expect(await m.service.review(req(), live())).toBe('allow');
    expect(m.calls()).toBe(1);
    expect(await m.service.review(req({ mission: ['outra coisa'] }), live())).toBe('allow');
    expect(m.calls()).toBe(2);
    expect(await m.service.review(req({ command: 'pnpm lint' }), live())).toBe('ask');
  });

  it('counts per session, forgets the session and the project, and audits codes only', async () => {
    const m = make(async () => '{"serve":"sim"}');
    m.service.set(P, true);
    m.service.note('s1', P, 'rule');
    m.service.note('s1', P, 'mission');
    m.service.note('s1', P, 'card');
    expect(m.service.state()).toEqual({ mission: [root], missionCounts: { s1: { approved: 2, asked: 1 } } });
    await m.service.review(req(), live());
    expect(JSON.stringify(m.audit.mock.calls)).not.toMatch(/pnpm|testes/);
    m.service.sessionEnded('s1');
    m.service.forget(P);
    expect(m.service.state()).toEqual({});
    m.kv.set('mission_projects', '{ruim');
    expect(m.service.isOn(P)).toBe(false);
  });
});
