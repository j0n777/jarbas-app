import fs from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';

/** Dangling links followed in a missing tail before giving up (`realResolveStrict` → undefined). */
const MAX_LINK_HOPS = 8;
/** Ancestors tried one by one, bottom up, before the binary search (an ACL-denied ancestor with a working link below). */
const LINEAR_LEVELS = 32;

/** The filesystem calls the resolver makes (a seam for tests: they drive link following with a fake on any platform). */
export interface PathFs {
  realpath(p: string): string;
  lstat(p: string): { isSymbolicLink(): boolean };
  readlink(p: string): string;
}
const NODE_FS: PathFs = {
  realpath: (p) => fs.realpathSync.native(p),
  lstat: (p) => fs.lstatSync(p),
  readlink: (p) => fs.readlinkSync(p),
};

function resolveWithin(abs: string, hops: number, fsx: PathFs): string | undefined {
  const tryReal = (q: string): string | undefined => {
    try {
      return fsx.realpath(q);
    } catch {
      return undefined;
    }
  };
  const direct = tryReal(abs);
  if (direct !== undefined) return direct;
  // chain[i]: i levels above abs; chain[0] (abs) does not resolve
  const chain: string[] = [abs];
  for (let c = abs; ; ) {
    const parent = path.dirname(c);
    if (parent === c) break;
    chain.push(parent);
    c = parent;
  }
  let at = -1;
  let found: string | undefined;
  for (let i = 1; i < chain.length && i <= LINEAR_LEVELS; i++) {
    found = tryReal(chain[i]!);
    if (found !== undefined) {
      at = i;
      break;
    }
  }
  if (found === undefined && chain.length - 1 > LINEAR_LEVELS) {
    // existence is monotone along the ancestors: binary search above the linear part (O(log depth) calls)
    let lo = LINEAR_LEVELS;
    let hi = chain.length;
    while (hi - lo > 1) {
      const mid = (lo + hi) >>> 1;
      const r = tryReal(chain[mid]!);
      if (r === undefined) lo = mid;
      else {
        hi = mid;
        found = r;
      }
    }
    if (found !== undefined) at = hi;
  }
  if (found === undefined) return abs;
  // the first missing segment may be a dangling link (or junction): follow it, bounded
  const first = chain[at - 1]!;
  let link = false;
  try {
    link = fsx.lstat(first).isSymbolicLink();
  } catch {
    link = false;
  }
  if (link) {
    if (hops <= 0) return undefined;
    let target: string;
    try {
      target = fsx.readlink(first);
    } catch {
      return undefined;
    }
    if (target.startsWith('\\\\?\\')) target = target.slice(4); // a junction's target comes as \\?\C:\…
    // `..` in a link target is walked by the kernel through whatever links it meets (`jx/../x`), not lexically as
    // path.resolve would: give up (the gate treats it as outside — Task 17 round 8)
    if (target.split(IS_WIN ? /[\\/]/ : '/').includes('..')) return undefined;
    return resolveWithin(path.join(path.resolve(found, target), path.relative(first, abs)), hops - 1, fsx);
  }
  return path.join(found, path.relative(chain[at]!, abs));
}

/**
 * Resolves symlinks/junctions of the deepest existing ancestor, keeping the non-existent tail; a dangling link at the
 * start of that tail is followed (up to MAX_LINK_HOPS). The deepest existing ancestor is searched bottom up for
 * LINEAR_LEVELS levels, then by binary search (never one filesystem call per segment of a hostile `a/a/a/…`).
 * Undefined when the tail starts with a link it cannot follow (unreadable, or a chain longer than MAX_LINK_HOPS).
 */
export function realResolveStrict(p: string, fsx: PathFs = NODE_FS): string | undefined {
  // `fsx`: tests only (a fake filesystem); production callers use node:fs
  return resolveWithin(path.resolve(p), MAX_LINK_HOPS, fsx);
}

/** realResolveStrict, falling back to the lexical path when a dangling link cannot be followed. */
export function realResolve(p: string): string {
  return realResolveStrict(p) ?? path.resolve(p);
}

const norm = (p: string) => (IS_WIN ? p.toLowerCase() : p);

/** True when `target` is `root` itself or below it (case-insensitive on Windows). */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(norm(root), norm(target));
  return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
}

/** Protected folders plus one subtree that is exempt from them (an isolated branch's worktree, which lives under the data dir). */
export type ProtectedPaths = readonly string[] & { readonly allowed?: string };

/**
 * `protectedPaths` with `allowed` exempted: a path is still protected unless it is inside `allowed` both as written and
 * after resolving links (a junction inside `allowed` that leads back into a protected folder stays protected). Nothing is
 * enumerated: the whole protected folder stays protected except that one subtree.
 */
export function withAllowed(protectedPaths: readonly string[], allowed: string): ProtectedPaths {
  return Object.assign([...protectedPaths], { allowed: path.resolve(allowed) });
}

/** True when `p` (lexically or after resolving links) is inside any of `protectedPaths`. */
export function isUnderAny(p: string, protectedPaths: ProtectedPaths): boolean {
  const abs = path.resolve(p);
  const real = realResolve(abs);
  const allowed = protectedPaths.allowed;
  if (allowed !== undefined && isInside(allowed, abs) && isInside(realResolve(allowed), real)) return false;
  return protectedPaths.some((prot) => {
    const protAbs = path.resolve(prot);
    const protReal = realResolve(protAbs);
    return isInside(protAbs, abs) || isInside(protReal, real) || isInside(protAbs, real) || isInside(protReal, abs);
  });
}

/** True when `dir` (lexically or after resolving links) contains, or is, any of `protectedPaths`. */
export function containsAny(dir: string, protectedPaths: readonly string[]): boolean {
  const abs = path.resolve(dir);
  const real = realResolve(abs);
  return protectedPaths.some((prot) => {
    const protAbs = path.resolve(prot);
    const protReal = realResolve(protAbs);
    return isInside(abs, protAbs) || isInside(real, protReal) || isInside(abs, protReal) || isInside(real, protAbs);
  });
}
