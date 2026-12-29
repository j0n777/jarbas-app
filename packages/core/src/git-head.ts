import fs from 'node:fs';
import path from 'node:path';
import { isInside, realResolve } from './paths';

/** HEAD (and a `.git` file) larger than this is never read. */
export const GIT_HEAD_MAX = 4096;
/** A branch name as shown: no whitespace, controls, format or separator characters, ≤ 200 (one class, one bounded quantifier). */
const BRANCH = /^[^\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const REF_PREFIX = 'ref: refs/heads/';
const GITDIR_PREFIX = 'gitdir: ';
/** Read-only, never following a final link where the platform supports it, never blocking on a FIFO. */
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/** A directory that is not a link or junction. */
function isRealDir(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The first line (trimmed) of a small regular file that is not a link (symbolic or hard); undefined otherwise. The
 * file is checked with lstat before opening and with fstat on the open descriptor, and at most GIT_HEAD_MAX + 1 bytes
 * are read.
 */
function firstLine(file: string): string | undefined {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > GIT_HEAD_MAX) return undefined;
  } catch {
    return undefined;
  }
  let fd: number;
  try {
    fd = fs.openSync(file, OPEN_FLAGS);
  } catch {
    return undefined;
  }
  try {
    const st = fs.fstatSync(fd);
    // nlink > 1: a hard link, i.e. another name for a file that may live outside the folder (git never hard-links HEAD)
    if (!st.isFile() || st.nlink > 1 || st.size > GIT_HEAD_MAX) return undefined;
    const buf = Buffer.alloc(GIT_HEAD_MAX + 1);
    let n = 0;
    for (;;) {
      const r = fs.readSync(fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
      if (n > GIT_HEAD_MAX) return undefined;
    }
    const text = buf.toString('utf8', 0, n);
    const nl = text.indexOf('\n');
    return (nl === -1 ? text : text.slice(0, nl)).trim();
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The git directory of `dir`: `<dir>/.git` when it is a real directory, or the target of a `.git` file's `gitdir:`
 * only when that target stays inside `dir`, both lexically and after resolving links (spec 3M §3.1).
 */
function gitDir(dir: string): string | undefined {
  const dotGit = path.join(dir, '.git');
  if (isRealDir(dotGit)) return dotGit;
  const line = firstLine(dotGit);
  if (line === undefined || !line.startsWith(GITDIR_PREFIX)) return undefined;
  const rel = line.slice(GITDIR_PREFIX.length).trim();
  if (rel.length === 0) return undefined;
  const target = path.resolve(dir, rel);
  if (!isInside(dir, target) || !isInside(realResolve(dir), realResolve(target)) || !isRealDir(target)) return undefined;
  return target;
}

/**
 * The branch checked out in `dir`, read lexically from its HEAD: never runs git, never follows a link or junction,
 * never reads a `gitdir:` outside `dir`. A detached HEAD is "(sha7)"; anything unreadable or unexpected is null.
 */
export function readGitBranch(dir: string | null): string | null {
  if (dir === null || !path.isAbsolute(dir)) return null;
  const gd = gitDir(path.resolve(dir));
  if (gd === undefined) return null;
  const head = firstLine(path.join(gd, 'HEAD'));
  if (head === undefined) return null;
  if (head.startsWith(REF_PREFIX)) {
    const name = head.slice(REF_PREFIX.length);
    return BRANCH.test(name) ? name : null;
  }
  return SHA.test(head) ? `(${head.slice(0, 7)})` : null;
}
