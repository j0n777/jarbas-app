import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AutonomyLevel } from '@jarbas/protocol';
import { AutonomyRepo, normalizeRoot, ProjectsRepo, sessionAutonomyLevel, Store } from '../src/index';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-autonomy-'));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
const dir = (name: string) => {
  const p = path.join(base, name);
  fs.mkdirSync(p, { recursive: true });
  return p;
};

function setup() {
  const store = Store.open(':memory:');
  return { store, repo: new AutonomyRepo(store), projects: new ProjectsRepo(store) };
}

describe('AutonomyRepo', () => {
  it('starts at "automatico" globally (shipped default since 17/11), with no project overrides', () => {
    const { repo } = setup();
    expect(repo.state()).toEqual({ global: 'automatico', projects: {} });
    expect(repo.effective(null)).toBe('automatico');
    expect(repo.effective('/x')).toBe('automatico');
  });

  it('a project override wins over the global default; null makes it follow the default again', () => {
    const { repo, projects } = setup();
    const p = projects.add(dir('a'), 'a', 1);
    repo.setGlobal('automatico');
    expect(repo.effective(p.root)).toBe('automatico');
    repo.setProject(p.root, 'planejar');
    expect(repo.override(p.root)).toBe('planejar');
    expect(repo.effective(p.root)).toBe('planejar');
    expect(repo.state()).toEqual({ global: 'automatico', projects: { [p.root]: 'planejar' } });
    repo.setProject(p.root, null);
    expect(repo.override(p.root)).toBeUndefined();
    expect(repo.effective(p.root)).toBe('automatico');
  });

  it('a corrupt stored value reads as "perguntar" (never more autonomy by accident)', () => {
    const { repo, store } = setup();
    store.db.prepare("INSERT INTO kv (key, value) VALUES ('autonomy:global', 'tudo')").run();
    store.db.prepare(`INSERT INTO kv (key, value) VALUES (?, 'yolo')`).run(`autonomy:project:${normalizeRoot('/p')}`);
    expect(repo.global()).toBe('perguntar');
    expect(repo.override('/p')).toBe('perguntar');
    expect(repo.effective('/p')).toBe('perguntar');
    expect(repo.state()).toEqual({ global: 'perguntar', projects: { [normalizeRoot('/p')]: 'perguntar' } });
  });

  it('a corrupt project value beats a permissive global default (fails closed, not open)', () => {
    const { repo, store } = setup();
    repo.setGlobal('autonomo_total');
    store.db.prepare(`INSERT INTO kv (key, value) VALUES (?, '')`).run(`autonomy:project:${normalizeRoot('/q')}`);
    expect(repo.effective('/q')).toBe('perguntar');
  });

  it('a session root (the real root, case preserved) maps lexically to its project; elsewhere the global default', () => {
    const { repo, projects } = setup();
    const p = projects.add(dir('Proj'), 'proj', 1);
    repo.setProject(p.root, 'autonomo_total');
    expect(repo.forSessionRoot(p.realRoot, projects.list())).toBe('autonomo_total');
    expect(repo.forSessionRoot(p.displayRoot, projects.list())).toBe('autonomo_total');
    expect(repo.forSessionRoot(dir('outra'), projects.list())).toBe('perguntar');
  });

  it('clearProject forgets the level (a re-registered project follows the default)', () => {
    const { repo, projects } = setup();
    const p = projects.add(dir('b'), 'b', 1);
    repo.setProject(p.root, 'autonomo_total');
    projects.remove(p.displayRoot);
    repo.clearProject(p.displayRoot);
    const again = projects.add(p.displayRoot, 'b', 2);
    expect(repo.effective(again.root)).toBe('automatico');
    expect(repo.state().projects).toEqual({});
  });

  it('persists in the database (another repo on the same store sees it)', () => {
    const { repo, store } = setup();
    repo.setGlobal('planejar');
    expect(new AutonomyRepo(store).global()).toBe('planejar');
  });

  it('bounds the number of overrides', () => {
    const { repo, store } = setup();
    const insert = store.db.prepare("INSERT INTO kv (key, value) VALUES (?, 'planejar')");
    for (let i = 0; i < 1000; i++) insert.run(`autonomy:project:${normalizeRoot(`/p${i}`)}`);
    expect(() => repo.setProject('/nova', 'planejar')).toThrow(/limite/);
    expect(() => repo.setProject('/p1', 'automatico')).not.toThrow();
    expect(Object.keys(repo.state().projects)).toHaveLength(1000);
  });
});

describe('session roots inside a project (Task 17 ruling F7)', () => {
  it('take the more restrictive of the project level and the global default, never raised by the project', () => {
    const { repo, projects } = setup();
    const p = projects.add(dir('Mono'), 'mono', 1);
    const sub = path.join(p.realRoot, 'packages', 'app');
    repo.setGlobal('autonomo_total');
    repo.setProject(p.root, 'planejar');
    expect(repo.forSessionRoot(sub, projects.list())).toBe('planejar');
    repo.setProject(p.root, 'perguntar');
    expect(repo.forSessionRoot(sub, projects.list())).toBe('perguntar');
    repo.setGlobal('perguntar');
    repo.setProject(p.root, 'autonomo_total');
    expect(repo.forSessionRoot(sub, projects.list())).toBe('perguntar');
    expect(repo.forSessionRoot(p.realRoot, projects.list())).toBe('autonomo_total'); // exact root: unchanged
    repo.setGlobal('automatico');
    expect(repo.forSessionRoot(sub, projects.list())).toBe('automatico');
    // a project that follows the default: the global default
    repo.setProject(p.root, null);
    repo.setGlobal('autonomo_total');
    expect(repo.forSessionRoot(sub, projects.list())).toBe('autonomo_total');
  });

  it('matches on a path-separator boundary only (proj2 is not inside proj)', () => {
    const { repo, projects } = setup();
    const p = projects.add(dir('proj'), 'proj', 1);
    repo.setGlobal('autonomo_total');
    repo.setProject(p.root, 'planejar');
    // not inside the project (not "planejar"); outside every registered project: at most "perguntar" (final review I3)
    expect(repo.forSessionRoot(dir('proj2'), projects.list())).toBe('perguntar');
    expect(repo.forSessionRoot(`${p.realRoot}2${path.sep}x`, projects.list())).toBe('perguntar');
    expect(repo.forSessionRoot(path.join(p.realRoot, 'x'), projects.list())).toBe('planejar');
    expect(repo.forSessionRoot(path.join(p.displayRoot, 'x'), projects.list())).toBe('planejar');
  });

  it('a root outside every registered project gets the global default, never above "perguntar" (final review I3)', () => {
    const { repo, projects } = setup();
    projects.add(dir('reg'), 'reg', 1);
    const outro = dir('outro-i3');
    for (const [global, want] of [['autonomo_total', 'perguntar'], ['automatico', 'perguntar'], ['perguntar', 'perguntar'], ['planejar', 'planejar']] as const) {
      repo.setGlobal(global);
      expect(repo.forSessionRoot(outro, projects.list())).toBe(want);
      expect(repo.forSessionRoot(outro, [])).toBe(want);
    }
  });

  it('nested projects: the deepest registered ancestor with an own level wins; none has one → global; an exact root without one is capped too', () => {
    const r = (p: string) => normalizeRoot(p);
    const outer = { root: r(path.join(base, 'n')), realRoot: path.join(base, 'n'), displayRoot: path.join(base, 'n') };
    const inner = { root: r(path.join(base, 'n', 'in')), realRoot: path.join(base, 'n', 'in'), displayRoot: path.join(base, 'n', 'in') };
    const deep = path.join(base, 'n', 'in', 'src');
    const own = (levels: Record<string, AutonomyLevel>) => (root: string) => levels[root];
    expect(sessionAutonomyLevel(deep, [outer, inner], own({ [outer.root]: 'planejar', [inner.root]: 'automatico' }), 'autonomo_total')).toBe('automatico');
    expect(sessionAutonomyLevel(deep, [inner, outer], own({ [outer.root]: 'planejar' }), 'autonomo_total')).toBe('planejar');
    expect(sessionAutonomyLevel(deep, [outer, inner], own({}), 'automatico')).toBe('automatico');
    // an exact match without an own level is still capped by a stricter enclosing project (review round 2, item 3)
    expect(sessionAutonomyLevel(inner.realRoot, [outer, inner], own({ [outer.root]: 'planejar' }), 'autonomo_total')).toBe('planejar');
    expect(sessionAutonomyLevel(inner.realRoot, [outer, inner], own({ [outer.root]: 'planejar', [inner.root]: 'automatico' }), 'autonomo_total')).toBe('automatico');
  });
});
