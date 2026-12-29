import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type PathFs, realResolveStrict } from '../src/index';

/**
 * A tiny fake filesystem (Task 17 round 8): directories, files and links keyed by absolute path. `realpath` walks the
 * segments like the kernel (a link is followed from its parent's real path; too many hops fail with ELOOP); `lstat` and
 * `readlink` look at the entry in its parent's real directory. Runs the same on every platform: no real links needed.
 */
function fakeFs(entries: { dirs?: string[]; links?: Record<string, string>; unreadable?: string[] }): PathFs {
  const dirs = new Set((entries.dirs ?? []).map((d) => path.resolve(d)));
  const links = new Map(Object.entries(entries.links ?? {}).map(([k, v]) => [path.resolve(k), v]));
  const unreadable = new Set((entries.unreadable ?? []).map((u) => path.resolve(u)));
  const fail = (code: string, p: string): never => {
    throw Object.assign(new Error(`${code}: ${p}`), { code });
  };
  const realpath = (p: string, depth = 0): string => {
    if (depth > 40) fail('ELOOP', p);
    const abs = path.resolve(p);
    const { root } = path.parse(abs);
    let cur = root;
    for (const seg of abs.slice(root.length).split(path.sep).filter(Boolean)) {
      const next = path.join(cur, seg);
      const target = links.get(next);
      if (target !== undefined) cur = realpath(path.resolve(cur, target), depth + 1);
      else if (dirs.has(next)) cur = next;
      else fail('ENOENT', next);
    }
    return cur;
  };
  const entry = (p: string): string => {
    const abs = path.resolve(p);
    return path.join(realpath(path.dirname(abs)), path.basename(abs));
  };
  return {
    realpath: (p) => realpath(p),
    lstat: (p) => {
      const e = entry(p);
      if (!links.has(e) && !dirs.has(e)) fail('ENOENT', p);
      return { isSymbolicLink: () => links.has(e) };
    },
    readlink: (p) => {
      const e = entry(p);
      if (unreadable.has(e)) fail('EACCES', p);
      const t = links.get(e);
      return t === undefined ? fail('EINVAL', p) : t;
    },
  };
}

const base = path.resolve('/fake-jarbas');
const at = (...parts: string[]) => path.join(base, ...parts);
const proj = at('proj');
const out = at('out');
const sep = path.sep;

describe('realResolveStrict — dangling links with a fake filesystem (every platform)', () => {
  it('a dangling link to an outside target resolves outside; to an inside target, inside', () => {
    const fx = fakeFs({ dirs: [base, proj, out], links: { [at('proj', 'notes.md')]: at('out', 'keys'), [at('proj', 'in.md')]: at('proj', 'new.md') } });
    expect(realResolveStrict(at('proj', 'notes.md'), fx)).toBe(at('out', 'keys'));
    expect(realResolveStrict(at('proj', 'in.md'), fx)).toBe(at('proj', 'new.md'));
    // a relative target resolves against the link's real parent, and the rest of the tail is kept
    const rel = fakeFs({ dirs: [base, proj, out], links: { [at('proj', 'sub')]: `new${sep}deep` } });
    expect(realResolveStrict(at('proj', 'sub', 'x.md'), rel)).toBe(at('proj', 'new', 'deep', 'x.md'));
  });

  it('a target with .. gives up, relative or absolute', () => {
    const fx = fakeFs({
      dirs: [base, proj, out, at('home'), at('home', 'autostart')],
      links: {
        [at('proj', 'jx')]: at('home', 'autostart'),
        [at('proj', 'rel.md')]: `jx${sep}..${sep}evil.txt`,
        [at('proj', 'abs.md')]: `${at('proj')}${sep}..${sep}out${sep}evil.txt`,
        [at('proj', 'slash.md')]: 'jx/../evil.txt',
      },
    });
    expect(realResolveStrict(at('proj', 'rel.md'), fx)).toBeUndefined();
    expect(realResolveStrict(at('proj', 'abs.md'), fx)).toBeUndefined();
    expect(realResolveStrict(at('proj', 'slash.md'), fx)).toBeUndefined();
  });

  it('a loop gives up', () => {
    const fx = fakeFs({ dirs: [base, proj], links: { [at('proj', 'a')]: at('proj', 'b'), [at('proj', 'b')]: at('proj', 'a') } });
    expect(realResolveStrict(at('proj', 'a', 'x.md'), fx)).toBeUndefined();
  });

  it('8 hops are followed; 9 give up', () => {
    const chain = (n: number) => {
      const links: Record<string, string> = {};
      for (let i = 1; i <= n; i++) links[at('proj', `c${i}`)] = i < n ? at('proj', `c${i + 1}`) : at('proj', 'end');
      return fakeFs({ dirs: [base, proj], links });
    };
    expect(realResolveStrict(at('proj', 'c1', 'x.md'), chain(8))).toBe(at('proj', 'end', 'x.md'));
    expect(realResolveStrict(at('proj', 'c1', 'x.md'), chain(9))).toBeUndefined();
  });

  it('a link that cannot be read gives up', () => {
    const fx = fakeFs({ dirs: [base, proj], links: { [at('proj', 'locked')]: at('out', 'x') }, unreadable: [at('proj', 'locked')] });
    expect(realResolveStrict(at('proj', 'locked', 'y'), fx)).toBeUndefined();
  });

  it('a working junction, then a dangling link below its target', () => {
    const fx = fakeFs({
      dirs: [base, proj, out, at('out', 'T'), at('secret')],
      links: { [at('proj', 'J')]: at('out', 'T'), [at('out', 'T', 'lnk')]: at('secret', 'x') },
    });
    expect(realResolveStrict(at('proj', 'J', 'lnk', 'f'), fx)).toBe(at('secret', 'x', 'f'));
    // the working junction alone resolves through realpath
    expect(realResolveStrict(at('proj', 'J', 'plain', 'f'), fx)).toBe(at('out', 'T', 'plain', 'f'));
  });

  it('no link: the deepest existing ancestor plus the missing tail; nothing resolvable: the path itself', () => {
    const fx = fakeFs({ dirs: [base, proj] });
    expect(realResolveStrict(at('proj', 'a', 'b'), fx)).toBe(at('proj', 'a', 'b'));
    expect(realResolveStrict(at('proj', 'a', 'b'), fakeFs({}))).toBe(at('proj', 'a', 'b'));
  });
});

describe('withAllowed (the isolated branch lives under the protected data dir)', () => {
  it('exempts only the allowed subtree, without listing anything, and keeps links, `..` and case tricks protected', async () => {
    const fsx = await import('node:fs');
    const os = await import('node:os');
    const pathx = await import('node:path');
    const { withAllowed, containsAny, isUnderAny } = await import('../src/paths');
    const data = fsx.realpathSync(fsx.mkdtempSync(pathx.join(os.tmpdir(), 'jarbas-allowed-')));
    try {
      const wt = pathx.join(data, 'worktrees', 'proj-abc123', 'abcd1234');
      fsx.mkdirSync(wt, { recursive: true });
      fsx.mkdirSync(pathx.join(data, 'worktrees', 'proj-abc123', 'outra'), { recursive: true });
      fsx.writeFileSync(pathx.join(data, 'jarbas.db'), 'x');
      fsx.mkdirSync(pathx.join(data, 'sessions'));
      const prot = withAllowed([data], wt);
      expect(isUnderAny(pathx.join(wt, 'src', 'a.ts'), prot)).toBe(false);
      expect(isUnderAny(wt, prot)).toBe(false);
      expect(containsAny(wt, prot)).toBe(false);
      for (const still of [
        pathx.join(data, 'jarbas.db'),
        pathx.join(data, 'sessions', 'x'),
        pathx.join(data, 'worktrees', 'proj-abc123', 'outra', 'f'),
        pathx.join(data, 'worktrees'),
        pathx.join(wt, '..', 'outra', 'f'),
        pathx.join(wt, '..', '..', '..', 'jarbas.db'),
      ]) expect(isUnderAny(still, prot), still).toBe(true);
      // the parent of the data dir still contains it
      expect(containsAny(pathx.dirname(data), prot)).toBe(true);
      // a link inside the allowed folder that leads into protected data stays protected
      try {
        fsx.symlinkSync(pathx.join(data, 'sessions'), pathx.join(wt, 'ln'), 'junction');
        expect(isUnderAny(pathx.join(wt, 'ln', 'x'), prot)).toBe(true);
      } catch {
        // no permission to create links here: the lexical cases above already ran
      }
      if (process.platform === 'win32') expect(isUnderAny(pathx.join(data, 'WORKTREES', 'proj-abc123', 'OUTRA', 'f'), prot)).toBe(true);
      // without an allowed subtree nothing changes
      expect(isUnderAny(pathx.join(wt, 'a.ts'), [data])).toBe(true);
    } finally {
      fsx.rmSync(data, { recursive: true, force: true });
    }
  });
});
