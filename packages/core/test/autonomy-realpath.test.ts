import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AutonomyRepo, ProjectsRepo, sessionAutonomyLevel, Store } from '../src/index';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-autonomy-rp-')));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
const dir = (name: string) => {
  const p = path.join(base, name);
  fs.mkdirSync(p, { recursive: true });
  return p;
};
/** A directory link (a junction on Windows: no privilege needed); undefined when the OS refuses. */
function link(target: string, at: string): string | undefined {
  try {
    fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
    return at;
  } catch {
    return undefined;
  }
}
function setup() {
  const store = Store.open(':memory:');
  return { repo: new AutonomyRepo(store), projects: new ProjectsRepo(store) };
}

describe('session roots reached through links (matched by realpath, like the projects)', () => {
  it('a link to the project root or to a folder inside it reaches the project; a link inside the project that leads outside does not', (ctx) => {
    const { repo, projects } = setup();
    const p = projects.add(dir('linked-proj'), 'p', 1);
    const sub = path.join(p.realRoot, 'pkg');
    fs.mkdirSync(sub, { recursive: true });
    const outside = dir('linked-outside');
    const toRoot = link(p.realRoot, path.join(base, 'via-root'));
    const toSub = link(sub, path.join(base, 'via-sub'));
    const escape = link(outside, path.join(p.realRoot, 'escape'));
    if (!toRoot || !toSub || !escape) return ctx.skip();

    repo.setProject(p.root, 'autonomo_total');
    repo.setGlobal('autonomo_total');
    // the link IS the project root: exact match, own level
    expect(repo.forSessionRoot(toRoot, projects.list())).toBe('autonomo_total');
    // the link leads to a folder inside the project: the more restrictive of project and global
    repo.setProject(p.root, 'planejar');
    expect(repo.forSessionRoot(toSub, projects.list())).toBe('planejar');
    expect(repo.forSessionRoot(path.join(toRoot, 'pkg'), projects.list())).toBe('planejar');
    // a link that sits inside the project but leads outside is NOT inside it: never above "perguntar"
    repo.setProject(p.root, 'autonomo_total');
    expect(repo.forSessionRoot(escape, projects.list())).toBe('perguntar');
    expect(repo.forSessionRoot(path.join(escape, 'deeper'), projects.list())).toBe('perguntar');
  });

  it('a project registered through a link: a session at the link or at the real folder gets its level', (ctx) => {
    const { repo, projects } = setup();
    const real = dir('reg-real');
    const viaLink = link(real, path.join(base, 'reg-link'));
    if (!viaLink) return ctx.skip();
    const p = projects.add(viaLink, 'p', 1);
    repo.setProject(p.root, 'automatico');
    expect(repo.forSessionRoot(viaLink, projects.list())).toBe('automatico');
    expect(repo.forSessionRoot(real, projects.list())).toBe('automatico');
  });

  it.skipIf(process.platform !== 'win32')('the \\\\?\\ prefix reaches the same project as the plain path', () => {
    const { repo, projects } = setup();
    const p = projects.add(dir('Pasta Com Nome Longo'), 'p', 1);
    repo.setProject(p.root, 'automatico');
    expect(repo.forSessionRoot(`\\\\?\\${p.realRoot}`, projects.list())).toBe('automatico');
    expect(repo.forSessionRoot(p.realRoot.toUpperCase(), projects.list())).toBe('automatico');
  });

  it('never raises a path that is not inside the project (the parent, a sibling with the same prefix, a missing child still resolves inside)', () => {
    const { repo, projects } = setup();
    const p = projects.add(dir('guard'), 'p', 1);
    repo.setProject(p.root, 'autonomo_total');
    repo.setGlobal('autonomo_total');
    const own = (r: string) => repo.override(r);
    expect(sessionAutonomyLevel(path.dirname(p.realRoot), projects.list(), own, 'autonomo_total')).toBe('perguntar');
    expect(sessionAutonomyLevel(`${p.realRoot}-sibling`, projects.list(), own, 'autonomo_total')).toBe('perguntar');
    expect(sessionAutonomyLevel(p.realRoot, projects.list(), own, 'autonomo_total')).toBe('autonomo_total');
    expect(sessionAutonomyLevel(path.join(p.realRoot, 'not', 'there', 'yet'), projects.list(), own, 'autonomo_total')).toBe('autonomo_total');
  });
});
