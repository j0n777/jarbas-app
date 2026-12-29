import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeRoot, ProjectsRepo, Store } from '../src/index';

describe('ProjectsRepo', () => {
  it('adds, lists, checks and removes projects with normalized roots', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-proj-'));
    const repo = new ProjectsRepo(Store.open(':memory:'));
    const p = repo.add(dir, 'Meu projeto', 5);
    expect(p).toMatchObject({ name: 'Meu projeto', createdAt: 5 });
    expect(repo.has(dir)).toBe(true);
    if (process.platform === 'win32') expect(repo.has(dir.toUpperCase())).toBe(true);
    expect(repo.list()).toHaveLength(1);
    repo.add(dir, 'Renomeado', 6);
    expect(repo.list()[0]!.name).toBe('Renomeado');
    repo.remove(dir);
    expect(repo.has(dir)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('ProjectsRepo canonical membership', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-proj-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  /** A junction on Windows (no privilege needed), a symlink elsewhere. */
  const link = (target: string, at: string) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');

  it('stores the canonical root and the resolved display root', () => {
    const dir = tmp();
    const repo = new ProjectsRepo(Store.open(':memory:'));
    const p = repo.add(dir, 'P', 1);
    expect(p.root).toBe(normalizeRoot(fs.realpathSync.native(dir)));
    expect(p.displayRoot).toBe(path.resolve(dir));
    expect(repo.list()[0]).toEqual(p);
  });

  it('keeps a case-preserved realpath (realRoot) next to the canonical key, for spawning', () => {
    const base = tmp();
    const real = path.join(base, 'MixedCase');
    fs.mkdirSync(real);
    const via = path.join(base, 'via');
    link(real, via);
    const repo = new ProjectsRepo(Store.open(':memory:'));
    const p = repo.add(via, 'P', 1);
    expect(p.realRoot).toBe(fs.realpathSync.native(real));
    expect(p.realRoot).toContain('MixedCase');
    expect(normalizeRoot(p.realRoot)).toBe(p.root);
    expect(repo.list()[0]).toEqual(p);
  });

  it('rows registered before realRoot existed fall back to the realpath of their display root', () => {
    const dir = tmp();
    const store = Store.open(':memory:');
    store.db.prepare('INSERT INTO projects (root, display_root, name, created_at) VALUES (?, ?, ?, ?)').run(normalizeRoot(dir), dir, 'Old', 1);
    const p = new ProjectsRepo(store).list()[0]!;
    expect(p.realRoot).toBe(fs.realpathSync.native(dir));
  });

  it('resolves a junction/symlink to the same project', () => {
    const base = tmp();
    const real = path.join(base, 'real');
    fs.mkdirSync(real);
    const via = path.join(base, 'via');
    link(real, via);
    const repo = new ProjectsRepo(Store.open(':memory:'));
    const p = repo.add(via, 'P', 1);
    expect(p.displayRoot).toBe(via);
    expect(repo.findByCanonical(real)).toEqual(p);
    expect(repo.findByCanonical(via)).toEqual(p);
    expect(repo.has(real)).toBe(true);
    repo.add(real, 'Again', 2);
    expect(repo.list()).toHaveLength(1);
    expect(repo.list()[0]).toMatchObject({ name: 'Again', displayRoot: real });
  });

  it('does not treat a subdirectory as a member', () => {
    const dir = tmp();
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);
    const repo = new ProjectsRepo(Store.open(':memory:'));
    repo.add(dir, 'P', 1);
    expect(repo.findByCanonical(sub)).toBeUndefined();
    expect(repo.has(sub)).toBe(false);
    expect(repo.findByCanonical(path.dirname(dir))).toBeUndefined();
  });

  it('removes a project addressed through a link', () => {
    const base = tmp();
    const real = path.join(base, 'real');
    fs.mkdirSync(real);
    const via = path.join(base, 'via');
    link(real, via);
    const repo = new ProjectsRepo(Store.open(':memory:'));
    repo.add(real, 'P', 1);
    repo.remove(via);
    expect(repo.list()).toEqual([]);
  });
});
