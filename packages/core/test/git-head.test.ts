import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GIT_HEAD_MAX, readGitBranch } from '../src/index';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-git-'));
  dirs.push(d);
  return d;
}
function repo(head: string): string {
  const d = tmp();
  fs.mkdirSync(path.join(d, '.git'));
  fs.writeFileSync(path.join(d, '.git', 'HEAD'), head);
  return d;
}
/** A directory link (a junction on Windows, which needs no privilege). */
function dirLink(target: string, link: string): void {
  fs.symlinkSync(target, link, 'junction');
}
/** Whether this platform lets the tests create a link of `kind`; probed once, the link tests are skipped otherwise. */
function canLink(kind: 'junction' | 'file' | 'hard'): boolean {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-git-probe-'));
  try {
    const target = path.join(d, kind === 'junction' ? 'target' : 'target.txt');
    if (kind === 'junction') fs.mkdirSync(target);
    else fs.writeFileSync(target, 'x');
    if (kind === 'hard') fs.linkSync(target, path.join(d, 'link'));
    else fs.symlinkSync(target, path.join(d, 'link'), kind);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
}
const NO_DIR_LINKS = !canLink('junction');
const NO_FILE_LINKS = !canLink('file');
const NO_HARD_LINKS = !canLink('hard');

describe('readGitBranch (lexical .git/HEAD)', () => {
  it('reads the branch of a normal repository', () => {
    expect(readGitBranch(repo('ref: refs/heads/main\n'))).toBe('main');
    expect(readGitBranch(repo('ref: refs/heads/feature/login-2\r\n'))).toBe('feature/login-2');
  });

  it('a detached HEAD is the short sha in parentheses (sha1 and sha256)', () => {
    expect(readGitBranch(repo(`${'a1b2c3d'.padEnd(40, '0')}\n`))).toBe('(a1b2c3d)');
    expect(readGitBranch(repo(`${'f'.repeat(64)}\n`))).toBe('(fffffff)');
  });

  it('null without .git, for a relative or null dir, or for anything unexpected', () => {
    expect(readGitBranch(tmp())).toBeNull();
    expect(readGitBranch(null)).toBeNull();
    expect(readGitBranch('relativo/pasta')).toBeNull();
    expect(readGitBranch(repo('ref: refs/tags/v1\n'))).toBeNull();
    expect(readGitBranch(repo('ref: refs/heads/a\u0007b\n'))).toBeNull();
    expect(readGitBranch(repo('ref: refs/heads/\n'))).toBeNull();
    expect(readGitBranch(repo('lixo'))).toBeNull();
    expect(readGitBranch(repo(`ref: refs/heads/${'x'.repeat(201)}\n`))).toBeNull();
  });

  it('a branch with invisible or C1 control characters is refused', () => {
    expect(readGitBranch(repo('ref: refs/heads/a‮b\n'))).toBeNull();
    expect(readGitBranch(repo('ref: refs/heads/a​b\n'))).toBeNull();
    expect(readGitBranch(repo('ref: refs/heads/a\u009bb\n'))).toBeNull();
    expect(readGitBranch(repo('ref: refs/heads/correção\n'))).toBe('correção');
  });

  it('a HEAD larger than GIT_HEAD_MAX is never read', () => {
    expect(readGitBranch(repo(`ref: refs/heads/main\n${'#'.repeat(GIT_HEAD_MAX)}`))).toBeNull();
  });

  it('a HEAD that is a directory, or a .git file larger than GIT_HEAD_MAX, is ignored', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, '.git', 'HEAD'), { recursive: true });
    expect(readGitBranch(d)).toBeNull();
    const e = tmp();
    fs.mkdirSync(path.join(e, 'real-git'));
    fs.writeFileSync(path.join(e, 'real-git', 'HEAD'), 'ref: refs/heads/dentro\n');
    fs.writeFileSync(path.join(e, '.git'), `gitdir: real-git\n${'#'.repeat(GIT_HEAD_MAX)}`);
    expect(readGitBranch(e)).toBeNull();
  });

  it('follows a .git file only to a gitdir inside the folder', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'real-git'));
    fs.writeFileSync(path.join(d, 'real-git', 'HEAD'), 'ref: refs/heads/dentro\n');
    fs.writeFileSync(path.join(d, '.git'), 'gitdir: real-git\n');
    expect(readGitBranch(d)).toBe('dentro');
    fs.writeFileSync(path.join(d, '.git'), `gitdir: ${path.join(d, 'real-git')}\r\n`);
    expect(readGitBranch(d)).toBe('dentro');
  });

  it('never follows a gitdir outside the folder (relative or absolute), even when it exists', () => {
    const outside = repo('ref: refs/heads/fora\n');
    const d = tmp();
    fs.writeFileSync(path.join(d, '.git'), `gitdir: ${path.relative(d, path.join(outside, '.git'))}\n`);
    expect(readGitBranch(d)).toBeNull();
    fs.writeFileSync(path.join(d, '.git'), `gitdir: ${path.join(outside, '.git')}\n`);
    expect(readGitBranch(d)).toBeNull();
    // A gitdir that is the folder itself or goes out and back in is resolved lexically first.
    fs.mkdirSync(path.join(d, 'g'));
    fs.writeFileSync(path.join(d, 'g', 'HEAD'), 'ref: refs/heads/volta\n');
    fs.writeFileSync(path.join(d, '.git'), `gitdir: ../${path.basename(d)}/g\n`);
    expect(readGitBranch(d)).toBe('volta');
  });

  it.skipIf(NO_DIR_LINKS)('never follows a .git that is a link or junction to another place', () => {
    const outside = repo('ref: refs/heads/fora\n');
    const d = tmp();
    dirLink(path.join(outside, '.git'), path.join(d, '.git'));
    expect(readGitBranch(d)).toBeNull();
  });

  it.skipIf(NO_DIR_LINKS)('never follows a gitdir inside the folder that is itself a link to outside', () => {
    const outside = repo('ref: refs/heads/fora\n');
    const d = tmp();
    dirLink(path.join(outside, '.git'), path.join(d, 'atalho'));
    fs.writeFileSync(path.join(d, '.git'), 'gitdir: atalho\n');
    expect(readGitBranch(d)).toBeNull();
  });

  it.skipIf(NO_DIR_LINKS)('never follows a gitdir whose parent inside the folder is a link to outside', () => {
    const outside = repo('ref: refs/heads/fora\n');
    const d = tmp();
    dirLink(outside, path.join(d, 'atalho'));
    fs.writeFileSync(path.join(d, '.git'), 'gitdir: atalho/.git\n');
    expect(readGitBranch(d)).toBeNull();
  });

  it.skipIf(NO_FILE_LINKS)('never reads a HEAD or a .git file that is a file link', () => {
    const outside = repo('ref: refs/heads/fora\n');
    const d = tmp();
    fs.mkdirSync(path.join(d, '.git'));
    fs.symlinkSync(path.join(outside, '.git', 'HEAD'), path.join(d, '.git', 'HEAD'), 'file');
    expect(readGitBranch(d)).toBeNull();
    const e = tmp();
    fs.mkdirSync(path.join(e, 'real-git'));
    fs.writeFileSync(path.join(e, 'real-git', 'HEAD'), 'ref: refs/heads/dentro\n');
    fs.writeFileSync(path.join(outside, 'gitfile'), 'gitdir: real-git\n');
    fs.symlinkSync(path.join(outside, 'gitfile'), path.join(e, '.git'), 'file');
    expect(readGitBranch(e)).toBeNull();
  });

  it.skipIf(NO_HARD_LINKS)('never reads a HEAD or a .git file that is a hard link (another name for an outside file)', () => {
    const outside = repo('ref: refs/heads/fora\n');
    const d = tmp();
    fs.mkdirSync(path.join(d, '.git'));
    fs.linkSync(path.join(outside, '.git', 'HEAD'), path.join(d, '.git', 'HEAD'));
    expect(readGitBranch(d)).toBeNull();
    const e = tmp();
    fs.mkdirSync(path.join(e, 'real-git'));
    fs.writeFileSync(path.join(e, 'real-git', 'HEAD'), 'ref: refs/heads/dentro\n');
    fs.writeFileSync(path.join(outside, 'gitfile'), 'gitdir: real-git\n');
    fs.linkSync(path.join(outside, 'gitfile'), path.join(e, '.git'));
    expect(readGitBranch(e)).toBeNull();
    // the same files as their only name are read normally
    fs.rmSync(path.join(outside, 'gitfile'));
    expect(readGitBranch(e)).toBe('dentro');
  });

  it('parsing stays linear on a HEAD full of near-matches', () => {
    const long = repo(`ref: refs/heads/${'a'.repeat(GIT_HEAD_MAX - 30)}`);
    const spaces = repo(`ref: refs/heads/${' '.repeat(GIT_HEAD_MAX - 30)}x`);
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) {
      expect(readGitBranch(long)).toBeNull();
      expect(readGitBranch(spaces)).toBeNull();
    }
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
