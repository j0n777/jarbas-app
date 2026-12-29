import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLog, EventLog, ProjectsRepo, RulesRepo, SessionManager, SessionRepo, SpawnRefusedError, Store, WorktreeRefusedError } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { SessionInfo } from '@jarbas/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { createWorktreeService, looksLikeGitRoot, slugOf } from '../src/worktrees';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-wt-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', windowsHide: true }).trim();

let counter = 0;
/** A real temporary git repository (one commit on `main`), or a plain folder / an empty repository. */
function makeRepo(kind: 'repo' | 'plain' | 'empty' = 'repo'): string {
  const dir = path.join(TMP, `p${++counter}`);
  fs.mkdirSync(dir);
  if (kind === 'plain') return fs.realpathSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  if (kind === 'repo') {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'first');
  }
  return fs.realpathSync(dir);
}

function setup(root: string, over: { resolveGit?: () => Promise<string | undefined>; register?: boolean } = {}) {
  const dataDir = path.join(TMP, `data${++counter}`);
  fs.mkdirSync(dataDir);
  const store = Store.open(':memory:');
  const projects = new ProjectsRepo(store);
  if (over.register !== false) projects.add(root, 'Meu Projeto', 1);
  const service = createWorktreeService({ dataDir, projects, ...(over.resolveGit ? { resolveGit: over.resolveGit } : {}) });
  return { dataDir, service, projects, store };
}

const req = (root: string, id = '0a1b2c3d-1111-2222-3333-444455556666', title = 'Landing page — prova') => ({ projectRoot: root, sessionId: id, title });

describe('slugOf / looksLikeGitRoot', () => {
  it('slugs are a-z0-9 words, bounded, never starting or ending with "-" or "--"', () => {
    expect(slugOf('Landing page — prova!', 'x')).toBe('landing-page-prova');
    expect(slugOf('--rf $(x) ..', 'x')).toBe('rf-x');
    expect(slugOf('Ação ñ', 'x')).toBe('acao-n');
    expect(slugOf('***', 'fallback')).toBe('fallback');
    expect(slugOf('a'.repeat(100), 'x').length).toBeLessThanOrEqual(30);
  });
  it('looks for a .git entry', () => {
    expect(looksLikeGitRoot(makeRepo('repo'))).toBe(true);
    expect(looksLikeGitRoot(makeRepo('plain'))).toBe(false);
  });
});

describe('worktree creation (real git)', () => {
  it('creates the worktree and a jarbas/ branch under <dataDir>/worktrees', async () => {
    const root = makeRepo();
    const { service, dataDir } = setup(root);
    const wt = await service.create(req(root));
    expect(wt.branch).toBe('jarbas/landing-page-prova-0a1b2c3d');
    expect(wt.path.startsWith(path.join(dataDir, 'worktrees'))).toBe(true);
    expect(fs.existsSync(path.join(wt.path, 'a.txt'))).toBe(true);
    expect(git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(wt.branch);
    expect(git(root, 'branch', '--list', wt.branch)).toContain(wt.branch);
    // the project folder itself is untouched
    expect(git(root, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  });

  it('refuses a folder that is not a git repository, with a PT-BR message', async () => {
    const root = makeRepo('plain');
    const { service } = setup(root);
    await expect(service.create(req(root))).rejects.toThrow(/não é um repositório git/);
  });

  it('refuses a repository without commits', async () => {
    const root = makeRepo('empty');
    const { service, dataDir } = setup(root);
    await expect(service.create(req(root))).rejects.toThrow(/nenhum commit/);
    expect(fs.existsSync(path.join(dataDir, 'worktrees'))).toBe(false);
  });

  it('refuses when git is missing', async () => {
    const root = makeRepo();
    const { service } = setup(root, { resolveGit: async () => undefined });
    await expect(service.create(req(root))).rejects.toThrow(/git não está instalado/);
    await expect(service.create(req(root))).rejects.toBeInstanceOf(WorktreeRefusedError);
  });

  it('refuses a project that is not registered, and a subfolder of a repository', async () => {
    const root = makeRepo();
    const unregistered = setup(root, { register: false });
    await expect(unregistered.service.create(req(root))).rejects.toThrow(/projeto registrado/);
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    const { service } = setup(sub);
    await expect(service.create(req(sub))).rejects.toThrow(/raiz do repositório/);
  });

  it('names never start with "-" (hostile titles and ids are sanitized)', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root, '--delete-me', '--force -D $(touch x)'));
    expect(wt.branch).toMatch(/^jarbas\/[a-z0-9][a-z0-9-]*$/);
    expect(path.basename(wt.path)).toBe('deleteme');
    expect(fs.existsSync(wt.path)).toBe(true);
  });
});

describe('worktree verify (real git): only a live worktree of THIS project, on its own branch, under the Jarbas base', () => {
  it('ok for a worktree this service made; gone once its folder is removed', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    expect(await service.verify!({ projectRoot: root, worktree: wt })).toBe('ok');
    fs.rmSync(wt.path, { recursive: true, force: true });
    expect(await service.verify!({ projectRoot: root, worktree: wt })).toBe('gone');
  });

  it('invalid: a folder under the base that is not a worktree, a branch that is not the folder\'s, a hostile branch name, a path outside the base', async () => {
    const root = makeRepo();
    const { service, dataDir } = setup(root);
    const wt = await service.create(req(root));
    const stray = path.join(dataDir, 'worktrees', 'x', 'stray');
    fs.mkdirSync(stray, { recursive: true });
    expect(await service.verify!({ projectRoot: root, worktree: { path: stray, branch: wt.branch } })).toBe('invalid');
    expect(await service.verify!({ projectRoot: root, worktree: { path: wt.path, branch: 'jarbas/other-branch' } })).toBe('invalid');
    expect(await service.verify!({ projectRoot: root, worktree: { path: wt.path, branch: '--force' } })).toBe('invalid');
    expect(await service.verify!({ projectRoot: root, worktree: { path: root, branch: 'main' } })).toBe('invalid');
    expect(await service.verify!({ projectRoot: root, worktree: { path: path.join(dataDir, 'worktrees'), branch: wt.branch } })).toBe('invalid');
  });

  it('invalid: the folder deleted and recreated EMPTY (git still lists it, as prunable); a normal worktree is still ok', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    expect(await service.verify!({ projectRoot: root, worktree: wt })).toBe('ok');
    fs.rmSync(wt.path, { recursive: true, force: true });
    fs.mkdirSync(wt.path, { recursive: true });
    expect(await service.verify!({ projectRoot: root, worktree: wt })).toBe('invalid');
  });

  it('invalid: a recreated folder whose .git file points somewhere other than this project\'s worktrees', async () => {
    const root = makeRepo();
    const other = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    const otherWt = path.join(path.dirname(wt.path), 'fake');
    git(other, 'worktree', 'add', '-q', '-b', 'jarbas/fake-0000', otherWt);
    fs.rmSync(wt.path, { recursive: true, force: true });
    fs.mkdirSync(wt.path, { recursive: true });
    fs.copyFileSync(path.join(otherWt, '.git'), path.join(wt.path, '.git'));
    expect(await service.verify!({ projectRoot: root, worktree: wt })).toBe('invalid');
  });

  it('invalid: a worktree of ANOTHER project (the folder is real, but not this project\'s)', async () => {
    const a = makeRepo();
    const b = makeRepo();
    const { service, projects } = setup(a);
    projects.add(b, 'Outro', 2);
    const wtB = await service.create(req(b));
    expect(await service.verify!({ projectRoot: b, worktree: wtB })).toBe('ok');
    expect(await service.verify!({ projectRoot: a, worktree: wtB })).toBe('invalid');
  });

  it('invalid: a project that is not registered', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    expect(await service.verify!({ projectRoot: path.join(root, 'nope'), worktree: wt })).toBe('invalid');
  });
});

describe('worktree removal (real git)', () => {
  it('removes a clean, merged worktree and its branch', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    await service.remove({ projectRoot: root, worktree: wt });
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(git(root, 'branch', '--list', wt.branch)).toBe('');
  });

  it('refuses a dirty worktree (uncommitted and untracked files), says where it is, and removes nothing', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    fs.writeFileSync(path.join(wt.path, 'novo.txt'), 'x');
    fs.appendFileSync(path.join(wt.path, 'a.txt'), 'mudou\n');
    const err = await service.remove({ projectRoot: root, worktree: wt }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(WorktreeRefusedError);
    expect((err as Error).message).toContain('2 arquivo(s) com mudança não salva');
    expect((err as Error).message).toContain(wt.path);
    expect(fs.existsSync(wt.path)).toBe(true);
    expect(git(root, 'branch', '--list', wt.branch)).toContain(wt.branch);
  });

  it('refuses a branch with commits not merged into the project branch, then removes it after the merge', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    fs.writeFileSync(path.join(wt.path, 'feature.txt'), 'f\n');
    git(wt.path, 'add', '.');
    git(wt.path, 'commit', '-q', '-m', 'feature');
    const err = await service.remove({ projectRoot: root, worktree: wt }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(WorktreeRefusedError);
    expect((err as Error).message).toMatch(/1 commit\(s\) que ainda não entraram em main/);
    expect(fs.existsSync(wt.path)).toBe(true);
    git(root, 'merge', '-q', '--no-edit', wt.branch);
    await service.remove({ projectRoot: root, worktree: wt });
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(git(root, 'branch', '--list', wt.branch)).toBe('');
  });

  it('never trusts a stored row: a folder outside the Jarbas worktrees or a foreign branch name is refused', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    await expect(service.remove({ projectRoot: root, worktree: { path: root, branch: 'jarbas/x-1' } })).rejects.toThrow(/não é um dos criados pelo Jarbas/);
    await expect(service.remove({ projectRoot: root, worktree: { path: path.join(TMP, 'x'), branch: 'main' } })).rejects.toThrow(/não é um dos criados pelo Jarbas/);
    await expect(service.remove({ projectRoot: root, worktree: { path: path.join(TMP, 'x'), branch: '-D' } })).rejects.toThrow(/não é um dos criados pelo Jarbas/);
    expect(git(root, 'branch', '--list', 'main')).toContain('main');
  });

  it('a worktree folder already deleted by hand: prunes it and drops the branch', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    fs.rmSync(wt.path, { recursive: true, force: true });
    await service.remove({ projectRoot: root, worktree: wt });
    expect(git(root, 'branch', '--list', wt.branch)).toBe('');
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(wt.branch);
  });
});

describe('worktree removal safety nets (real git)', () => {
  it('refuses to delete git-ignored files silently: lists names, then removes only with allowIgnored', async () => {
    const root = makeRepo();
    fs.writeFileSync(path.join(root, '.gitignore'), '.env.local\nnode_modules/\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'ignore');
    const { service } = setup(root);
    const wt = await service.create(req(root));
    fs.writeFileSync(path.join(wt.path, '.env.local'), 'SECRET=1');
    const err = await service.remove({ projectRoot: root, worktree: wt }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(WorktreeRefusedError);
    expect((err as Error).message).toContain('.env.local');
    expect((err as Error).message).toContain('Remover mesmo assim (apaga 1 arquivos ignorados)');
    expect(fs.existsSync(path.join(wt.path, '.env.local'))).toBe(true);
    await service.remove({ projectRoot: root, worktree: wt, allowIgnored: true });
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(git(root, 'branch', '--list', wt.branch)).toBe('');
  });

  it('allowIgnored never overrides real uncommitted changes', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    fs.writeFileSync(path.join(wt.path, 'novo.txt'), 'x');
    await expect(service.remove({ projectRoot: root, worktree: wt, allowIgnored: true })).rejects.toThrow(/mudança não salva/);
    expect(fs.existsSync(wt.path)).toBe(true);
  });

  it('a detached HEAD with commits that no branch holds is refused with the sha; saving it on a branch unblocks it', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    git(wt.path, 'checkout', '-q', '--detach');
    fs.writeFileSync(path.join(wt.path, 'solto.txt'), 's\n');
    git(wt.path, 'add', '.');
    git(wt.path, 'commit', '-q', '-m', 'solto');
    const sha = git(wt.path, 'rev-parse', 'HEAD');
    const err = await service.remove({ projectRoot: root, worktree: wt }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(WorktreeRefusedError);
    expect((err as Error).message).toContain(sha.slice(0, 7));
    expect((err as Error).message).toMatch(/1 commit/);
    expect(fs.existsSync(wt.path)).toBe(true);
    git(root, 'branch', 'salvo', sha);
    await service.remove({ projectRoot: root, worktree: wt });
    expect(fs.existsSync(wt.path)).toBe(false);
  });

  it('a failed worktree add (hook exit 1) leaves no folder, no branch and no worktree entry', async () => {
    const root = makeRepo();
    const hook = path.join(root, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(hook, '#!/bin/sh\necho "hook recusou" >&2\nexit 1\n', { mode: 0o755 });
    const { service, dataDir } = setup(root);
    const err = await service.create(req(root)).catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('hook recusou');
    expect(git(root, 'branch', '--list', 'jarbas/*')).toBe('');
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain('refs/heads/jarbas/');
    const base = path.join(dataDir, 'worktrees');
    const left = fs.existsSync(base) ? fs.readdirSync(base).flatMap((d) => fs.readdirSync(path.join(base, d))) : [];
    expect(left).toEqual([]);
  });

  it('error messages carry the last non-empty stderr line', async () => {
    const root = makeRepo();
    const calls: string[][] = [];
    const run: import('../src/worktrees').GitRun = async (_g, args) => {
      calls.push(args);
      if (args[0] === 'worktree' && args[1] === 'add') return { ok: false, stderr: 'warning: ruído\nfatal: motivo real\n\n' };
      if (args.includes('--is-inside-work-tree')) return { ok: true, stdout: ['true', root, ''].join('\n') };
      if (args.some((x) => x.startsWith('refs/heads/'))) return { ok: false, stderr: '' };
      return { ok: true, stdout: args[0] === 'rev-parse' ? 'abc1234\n' : '' };
    };
    const dataDir = path.join(TMP, `data${++counter}`);
    fs.mkdirSync(dataDir);
    const store = Store.open(':memory:');
    const projects = new ProjectsRepo(store);
    projects.add(root, 'P', 1);
    const service = createWorktreeService({ dataDir, projects, run });
    const err = await service.create(req(root)).catch((e) => e as Error);
    expect((err as Error).message).toContain('fatal: motivo real');
    expect((err as Error).message).not.toContain('warning: ruído');
  });

  it('refuses when the branch name already exists, without touching it', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    git(root, 'branch', 'jarbas/landing-page-prova-0a1b2c3d');
    await expect(service.create(req(root))).rejects.toThrow(/já existe/);
    expect(git(root, 'branch', '--list', 'jarbas/landing-page-prova-0a1b2c3d')).toContain('jarbas/');
  });

  it('an interrupted removal (folder without .git, only empty dirs) is cleaned and the merged branch deleted', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    git(root, 'worktree', 'remove', '--force', wt.path);
    fs.mkdirSync(path.join(wt.path, 'sub', 'vazio'), { recursive: true });
    await service.remove({ projectRoot: root, worktree: wt });
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(git(root, 'branch', '--list', wt.branch)).toBe('');
  });

  it('an interrupted removal with files left behind is refused, naming the folder', async () => {
    const root = makeRepo();
    const { service } = setup(root);
    const wt = await service.create(req(root));
    git(root, 'worktree', 'remove', '--force', wt.path);
    fs.mkdirSync(wt.path, { recursive: true });
    fs.writeFileSync(path.join(wt.path, 'resto.txt'), 'r');
    const err = await service.remove({ projectRoot: root, worktree: wt }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(WorktreeRefusedError);
    expect((err as Error).message).toContain(wt.path);
    expect(fs.existsSync(path.join(wt.path, 'resto.txt'))).toBe(true);
  });
});

describe('SessionManager with an isolated branch', () => {
  function manager(root: string) {
    const { service, projects, store, dataDir } = setup(root);
    void projects;
    let n = 0;
    const sessions = new SessionRepo(store);
    const factory = new FakeAdapterFactory();
    const m = new SessionManager({
      nodeId: 'local',
      sessions,
      events: new EventLog(store, () => 1),
      audit: new AuditLog(store, () => 1),
      rules: new RulesRepo(store),
      factories: { pty: factory },
      protectedPaths: [dataDir],
      worktrees: service,
      now: () => 1,
      newId: () => `abcdef0${++n}-0000-0000-0000-000000000000`,
    });
    return { m, sessions, factory, dataDir, store };
  }
  const spec = (root: string, extra: Record<string, unknown> = {}) => ({ kind: 'pty' as const, preset: 'shell', projectRoot: root, title: 'Teste isolado', ...extra });

  it('spawns in the worktree: the session records path and branch, the adapter gets the worktree as its folder, the row survives a reload', async () => {
    const root = makeRepo();
    const { m, sessions, factory, dataDir } = manager(root);
    const info: SessionInfo = await m.spawn({ ...spec(root), isolate: true }, { actor: 'user' });
    expect(info.status).toBe('running');
    expect(info.projectRoot).toBe(root);
    expect(info.worktree?.branch).toBe('jarbas/teste-isolado-abcdef01');
    expect(info.worktree?.path.startsWith(path.join(dataDir, 'worktrees'))).toBe(true);
    expect(factory.last().info.worktree).toEqual(info.worktree);
    expect('isolate' in info).toBe(false);
    expect(sessions.get(info.id)?.worktree).toEqual(info.worktree);
  });

  it('without isolate the session has no worktree and nothing is created', async () => {
    const root = makeRepo();
    const { m, dataDir } = manager(root);
    const info = await m.spawn(spec(root), { actor: 'user' });
    expect(info.worktree).toBeUndefined();
    expect(fs.existsSync(path.join(dataDir, 'worktrees'))).toBe(false);
  });

  it('refuses isolate for a non-git project with a SpawnRefusedError and creates no row', async () => {
    const root = makeRepo('plain');
    const { m, sessions } = manager(root);
    const err = await m.spawn({ ...spec(root), isolate: true }, { actor: 'user' }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(SpawnRefusedError);
    expect((err as SpawnRefusedError).code).toBe('worktree_refused');
    expect((err as Error).message).toMatch(/não é um repositório git/);
    expect(sessions.list()).toHaveLength(0);
  });

  it('refuses isolate when no worktree provider exists', async () => {
    const root = makeRepo();
    const store = Store.open(':memory:');
    const m = new SessionManager({ nodeId: 'local', sessions: new SessionRepo(store), events: new EventLog(store, () => 1), audit: new AuditLog(store, () => 1), rules: new RulesRepo(store), factories: { pty: new FakeAdapterFactory() } });
    await expect(m.spawn({ ...spec(root), isolate: true }, { actor: 'user' })).rejects.toThrow(/ramo isolado não está disponível/);
  });

  it('removes the isolated branch only after the session is stopped, never while dirty', async () => {
    const root = makeRepo();
    const { m, sessions } = manager(root);
    const info = await m.spawn({ ...spec(root), isolate: true }, { actor: 'user' });
    await expect(m.removeWorktree(info.id, 'user')).rejects.toThrow(/pare a sessão/);
    await m.stop(info.id, 'test', 'user');
    fs.writeFileSync(path.join(info.worktree!.path, 'sujo.txt'), 'x');
    await expect(m.removeWorktree(info.id, 'user')).rejects.toThrow(/mudança não salva/);
    expect(sessions.get(info.id)?.worktree).toBeDefined();
    fs.rmSync(path.join(info.worktree!.path, 'sujo.txt'));
    const updates: SessionInfo[] = [];
    m.onSessionUpdate((i) => updates.push(i));
    const after = await m.removeWorktree(info.id, 'user');
    expect(after.worktree).toBeUndefined();
    expect(sessions.get(info.id)?.worktree).toBeUndefined();
    expect(updates.at(-1)?.worktree).toBeUndefined();
    expect(fs.existsSync(info.worktree!.path)).toBe(false);
    await expect(m.removeWorktree(info.id, 'user')).rejects.toThrow(/não tem ramo isolado/);
  });
});
