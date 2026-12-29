import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { toSpawnCommand } from '@jarbas/adapter-pty';
import { isInside, normalizeRoot, realResolve, WorktreeRefusedError, type WorktreeProvider } from '@jarbas/core';
import { minimalEnv, resolveExecutable } from '@jarbas/platform';
import type { Project, SessionWorktree } from '@jarbas/protocol';

const GIT_TIMEOUT_MS = 30_000;
/** `worktree add` / `remove` check out or delete a whole tree: a big repository needs minutes, not seconds. */
const GIT_LONG_TIMEOUT_MS = 5 * 60_000;
/** Ignored items listed by name in a refusal. */
const NAMES_SHOWN = 10;
/** Branches the Jarbas creates: `jarbas/<slug>-<short id>`. Anything else in a stored row is refused (never passed to git). */
const BRANCH = /^jarbas\/[a-z0-9][a-z0-9-]{0,80}$/;
const SLUG_MAX = 30;

/**
 * One git call: `git <args>` in `cwd` with no shell, a minimal environment and a timeout. A failure may carry `timedOut` (the whole
 * process tree was stopped) or `overflow` (the output passed the buffer: `stdout` holds what was read before git was stopped).
 */
export type GitRun = (
  git: string,
  args: string[],
  cwd: string,
  timeoutMs?: number,
) => Promise<{ ok: true; stdout: string } | { ok: false; stderr: string; stdout?: string; timedOut?: true; overflow?: true }>;

const MAX_BUFFER = 4 * 1024 * 1024;

/** Stops a process and everything it started (a hook, a credential helper): `taskkill /T` on Windows, the process group elsewhere. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/**
 * A runner for one program: no shell, a minimal environment (plus the `extraAllow` names of the daemon's own, and the fixed `extraEnv`).
 * `runGit` is the one for git; the GitHub CLI's runner (git-review.ts) adds the names that carry the user's login.
 * On a timeout the whole process tree is killed (not only git) and the answer says so in Portuguese.
 */
export function makeRunner(extraAllow: readonly string[] = [], extraEnv: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' }): GitRun {
  return async (git, args, cwd, timeoutMs = GIT_TIMEOUT_MS) => {
    const cmd = toSpawnCommand(git, args);
    const opts = {
      cwd,
      // GIT_* variables of the daemon's own environment never reach git; no prompt can block it
      env: { ...minimalEnv(process.env, extraAllow), ...extraEnv },
      windowsHide: true,
      maxBuffer: MAX_BUFFER,
      // its own process group, so a timeout can stop the hooks too (Windows has taskkill /T instead)
      detached: process.platform !== 'win32',
    };
    return new Promise((resolve) => {
      let timedOut = false;
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      let grace: NodeJS.Timeout | undefined;
      const finish = (r: Awaited<ReturnType<GitRun>>): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(grace);
        resolve(r);
      };
      const cb = (err: (Error & { stdout?: unknown; stderr?: unknown; code?: unknown }) | null, stdout: string | Buffer, stderr: string | Buffer): void => {
        if (!err) return finish({ ok: true, stdout: stdout.toString() });
        if (timedOut) return finish({ ok: false, stderr: `tempo esgotado: o comando passou de ${Math.round(timeoutMs / 1000)} s e foi interrompido`, timedOut: true });
        if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          return finish({ ok: false, stderr: String(err.stderr ?? ''), stdout: String(err.stdout ?? stdout ?? ''), overflow: true });
        }
        finish({ ok: false, stderr: String(err.stderr ?? stderr ?? err.message ?? '') });
      };
      const child =
        typeof cmd.args === 'string'
          ? execFile(cmd.file, [cmd.args], { ...opts, windowsVerbatimArguments: true }, cb)
          : execFile(cmd.file, cmd.args, opts, cb);
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
        // if a stray descendant keeps the pipes open, do not wait for it forever
        grace = setTimeout(() => finish({ ok: false, stderr: `tempo esgotado: o comando passou de ${Math.round(timeoutMs / 1000)} s e foi interrompido`, timedOut: true }), 5000);
      }, timeoutMs);
    });
  };
}

export const runGit: GitRun = makeRunner();

export interface WorktreeServiceOptions {
  dataDir: string;
  /** The registered projects: an isolated branch is only created for one (exact root). */
  projects: { findByCanonical(root: string): Project | undefined };
  /** Default: `git` from PATH. Undefined: git is missing. */
  resolveGit?: () => Promise<string | undefined>;
  run?: GitRun;
}

/** Cheap check for the "Ramo isolado" option: the project root has a `.git` (a folder, or the file of a linked worktree). */
export function looksLikeGitRoot(root: string): boolean {
  try {
    return fs.existsSync(path.join(root, '.git'));
  } catch {
    return false;
  }
}

/** `a-z0-9` words joined by `-`, at most SLUG_MAX, never starting or ending with `-`; `fallback` when nothing is left. */
export function slugOf(text: string, fallback: string): string {
  const s = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, SLUG_MAX)
    .replace(/^-+|-+$/g, '');
  return s === '' ? fallback : s;
}

/** The last non-empty line of git's stderr: that is the line that says why (hooks and progress print before it). */
const lastLine = (text: string): string => (text.split(/\r?\n/).reverse().find((l) => l.trim() !== '') ?? '').trim().slice(0, 300);

/** A folder tree made only of (possibly nested) empty folders. */
function onlyEmptyDirs(dir: string): boolean {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).every((e) => e.isDirectory() && !e.isSymbolicLink() && onlyEmptyDirs(path.join(dir, e.name)));
  } catch {
    return false;
  }
}

/**
 * Ramo isolado: `git worktree add` under `<dataDir>/worktrees/<project>/<short id>` on a new `jarbas/<slug>-<short id>`
 * branch, and its removal. Only `execFile` with fixed argument lists (names are sanitized and sit behind `--`). The only
 * `--force` is the cleanup of what a failed `worktree add` of THIS call just created; a removal never forces.
 * Docs: https://git-scm.com/docs/git-worktree
 */
export function createWorktreeService(o: WorktreeServiceOptions): WorktreeProvider {
  const run = o.run ?? runGit;
  const base = path.join(o.dataDir, 'worktrees');

  const gitPath = async (): Promise<string> => {
    const git = await (o.resolveGit ? o.resolveGit() : resolveExecutable('git'));
    if (!git) throw new WorktreeRefusedError('o git não está instalado neste computador (não está no PATH): instale o git e peça de novo');
    return git;
  };
  const ok = async (git: string, args: string[], cwd: string, what: string, timeoutMs?: number): Promise<string> => {
    const r = await run(git, args, cwd, timeoutMs);
    if (!r.ok) throw new WorktreeRefusedError(`${what}: ${lastLine(r.stderr) || 'o git falhou'}`);
    return r.stdout;
  };

  return {
    async create({ projectRoot, sessionId, title }) {
      const project = o.projects.findByCanonical(projectRoot);
      if (!project) throw new WorktreeRefusedError('o ramo isolado só vale para um projeto registrado, pela pasta exata dele');
      const root = project.realRoot;
      const git = await gitPath();
      const inside = await run(git, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], root);
      const [flag, top] = inside.ok ? inside.stdout.split(/\r?\n/) : [];
      if (flag?.trim() !== 'true') throw new WorktreeRefusedError('esta pasta não é um repositório git: o ramo isolado só existe em projeto com git');
      if (!top || normalizeRoot(realResolve(top.trim())) !== normalizeRoot(realResolve(root))) {
        throw new WorktreeRefusedError('a pasta do projeto não é a raiz do repositório git: registre a pasta da raiz para usar o ramo isolado');
      }
      const head = await run(git, ['rev-parse', '--verify', '-q', 'HEAD'], root);
      if (!head.ok) throw new WorktreeRefusedError('o repositório ainda não tem nenhum commit: faça o primeiro commit e peça de novo');

      const short = sessionId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || createHash('sha1').update(sessionId).digest('hex').slice(0, 8);
      const branch = `jarbas/${slugOf(title, 'sessao')}-${short}`;
      if (!BRANCH.test(branch)) throw new WorktreeRefusedError('não foi possível montar um nome seguro para o ramo isolado');
      const projectDir = `${slugOf(project.name, 'projeto')}-${createHash('sha1').update(normalizeRoot(root)).digest('hex').slice(0, 6)}`;
      const dir = path.join(base, projectDir, short);
      if (fs.existsSync(dir)) throw new WorktreeRefusedError(`a pasta do ramo isolado já existe: ${dir}`);

      if ((await run(git, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], root)).ok) {
        throw new WorktreeRefusedError(`o ramo ${branch} já existe: nada foi criado`);
      }
      const added = await run(git, ['worktree', 'add', '-b', branch, '--', dir, 'HEAD'], root, GIT_LONG_TIMEOUT_MS);
      if (added.ok) return { path: dir, branch };
      // the folder and the branch did not exist before this call, so whatever is there now is what this failed call made
      // (a post-checkout hook that exits 1, or a timeout, leaves both behind): clean it, forcing only that
      const left: string[] = [];
      if (fs.existsSync(dir)) {
        await run(git, ['worktree', 'remove', '--force', '--', dir], root, GIT_LONG_TIMEOUT_MS);
        if (fs.existsSync(dir)) left.push(`a pasta ${dir}`);
      }
      await run(git, ['worktree', 'prune'], root);
      if ((await run(git, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], root)).ok) {
        if (!(await run(git, ['branch', '-D', '--', branch], root)).ok) left.push(`o ramo ${branch}`);
      }
      throw new WorktreeRefusedError(
        `não consegui criar o ramo isolado: ${lastLine(added.stderr) || 'o git falhou'}` +
          (left.length > 0 ? ` (sobrou ${left.join(' e ')}: apague à mão antes de tentar de novo)` : ''),
      );
    },

    /**
     * Whether a stored row is still a live worktree of THIS project: a folder under the Jarbas base (links resolved), a Jarbas
     * branch name, and a worktree that `git worktree list` of the project itself reports on exactly that branch. Never throws.
     */
    async verify({ projectRoot, worktree }: { projectRoot: string; worktree: SessionWorktree }) {
      const dir = path.resolve(worktree.path);
      if (!isInside(base, dir) || normalizeRoot(dir) === normalizeRoot(base) || !BRANCH.test(worktree.branch)) return 'invalid';
      const project = o.projects.findByCanonical(projectRoot);
      if (!project) return 'invalid';
      if (!fs.existsSync(dir)) return 'gone';
      const real = realResolve(dir);
      if (!isInside(realResolve(base), real) || normalizeRoot(real) === normalizeRoot(realResolve(base))) return 'invalid';
      try {
        const git = await gitPath();
        const listed = await run(git, ['worktree', 'list', '--porcelain'], project.realRoot);
        if (!listed.ok) return 'invalid';
        // one block per worktree: "worktree <path>", "branch <ref>", and a "prunable <why>" line when its folder is gone/broken
        let found: { branch?: string; prunable: boolean } | undefined;
        for (const block of listed.stdout.split(/\r?\n\s*\r?\n/)) {
          const lines = block.split(/\r?\n/);
          const at = lines.find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
          if (at === undefined || normalizeRoot(realResolve(at)) !== normalizeRoot(real)) continue;
          found = { branch: lines.find((l) => l.startsWith('branch '))?.slice('branch '.length).trim(), prunable: lines.some((l) => l === 'prunable' || l.startsWith('prunable ')) };
          break;
        }
        if (!found || found.prunable || found.branch !== `refs/heads/${worktree.branch}`) return 'invalid';
        // a deleted-and-recreated folder is not the worktree: `.git` must be the FILE git wrote, pointing into THIS project's worktrees
        const dotGit = path.join(real, '.git');
        if (!fs.lstatSync(dotGit).isFile()) return 'invalid';
        const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1];
        const common = await run(git, ['rev-parse', '--path-format=absolute', '--git-common-dir'], project.realRoot);
        if (!pointer || !common.ok) return 'invalid';
        if (!isInside(path.join(realResolve(common.stdout.trim()), 'worktrees'), realResolve(path.resolve(real, pointer)))) return 'invalid';
        const top = await run(git, ['rev-parse', '--show-toplevel'], real);
        if (!top.ok || normalizeRoot(realResolve(top.stdout.trim())) !== normalizeRoot(real)) return 'invalid';
        return 'ok';
      } catch {
        return 'invalid';
      }
    },

    async remove({ projectRoot, worktree, allowIgnored }: { projectRoot: string; worktree: SessionWorktree; allowIgnored?: boolean }) {
      // a stored row is never trusted blindly: only a folder under the Jarbas worktrees and a Jarbas branch name reach git
      const dir = path.resolve(worktree.path);
      if (!isInside(base, dir) || normalizeRoot(dir) === normalizeRoot(base) || !BRANCH.test(worktree.branch)) {
        throw new WorktreeRefusedError('o ramo isolado registrado não é um dos criados pelo Jarbas: nada foi removido');
      }
      const project = o.projects.findByCanonical(projectRoot);
      const root = project?.realRoot ?? projectRoot;
      if (!fs.existsSync(root)) throw new WorktreeRefusedError(`a pasta do projeto não existe mais: ${root}`);
      const git = await gitPath();

      let present = fs.existsSync(dir);
      if (present && !fs.existsSync(path.join(dir, '.git'))) {
        // a removal that was interrupted: git no longer knows this folder. Only empty folders are cleaned up by us.
        if (!onlyEmptyDirs(dir)) {
          throw new WorktreeRefusedError(
            `a pasta ${dir} não é mais um ramo isolado válido (não tem .git) e ainda tem arquivos: confira o que há nela, apague-a à mão e peça de novo (nada foi removido)`,
          );
        }
        fs.rmSync(dir, { recursive: true, force: true });
        present = false;
      }

      if (present) {
        const status = await run(git, ['status', '--porcelain', '--ignored'], dir);
        if (!status.ok) throw new WorktreeRefusedError(`não consegui conferir o ramo isolado em ${dir}: ${lastLine(status.stderr) || 'o git falhou'}`);
        const lines = status.stdout.split(/\r?\n/).filter((l) => l.trim() !== '');
        const ignored = lines.filter((l) => l.startsWith('!! ')).map((l) => l.slice(3));
        const dirty = lines.length - ignored.length;
        if (dirty > 0) {
          throw new WorktreeRefusedError(
            `o ramo isolado tem ${dirty} arquivo(s) com mudança não salva em ${dir}: faça commit ou descarte e peça de novo (nada foi removido)`,
          );
        }
        if (ignored.length > 0 && allowIgnored !== true) {
          const shown = ignored.slice(0, NAMES_SHOWN).join(', ');
          const more = ignored.length > NAMES_SHOWN ? ` e mais ${ignored.length - NAMES_SHOWN}` : '';
          throw new WorktreeRefusedError(
            `o ramo isolado tem ${ignored.length} item(ns) ignorado(s) pelo git em ${dir} que seriam apagados (não vão para nenhum commit): ${shown}${more}. ` +
              `Se não precisa deles, use "Remover mesmo assim (apaga ${ignored.length} arquivos ignorados)" (nada foi removido)`,
          );
        }
        // commits made on a detached HEAD belong to no branch: deleting the folder would lose them
        const symbolic = await run(git, ['symbolic-ref', '-q', 'HEAD'], dir);
        if (!symbolic.ok) {
          const head = await run(git, ['rev-parse', 'HEAD'], dir);
          const sha = head.ok ? head.stdout.trim() : '';
          const count = sha === '' ? undefined : await run(git, ['rev-list', '--count', sha, '--not', '--branches'], root);
          const lost = count?.ok ? Number.parseInt(count.stdout.trim(), 10) : Number.NaN;
          if (sha === '' || !Number.isFinite(lost) || lost > 0) {
            const n = Number.isFinite(lost) ? `${lost} commit(s)` : 'commits';
            throw new WorktreeRefusedError(
              `o ramo isolado está com o HEAD solto${sha ? ` em ${sha.slice(0, 10)}` : ''}, com ${n} que não estão em nenhum ramo e se perderiam: ` +
                `crie um ramo para eles (git branch <nome> ${sha.slice(0, 10) || '<sha>'}) em ${dir} e peça de novo (nada foi removido)`,
            );
          }
        }
      }
      // commits of the branch that the project's current branch does not have yet
      const ahead = await run(git, ['rev-list', '--count', `HEAD..refs/heads/${worktree.branch}`, '--'], root);
      const pending = ahead.ok ? Number.parseInt(ahead.stdout.trim(), 10) : 0;
      if (Number.isFinite(pending) && pending > 0) {
        const cur = await run(git, ['rev-parse', '--abbrev-ref', 'HEAD'], root);
        const name = cur.ok ? cur.stdout.trim() : '';
        const into = name !== '' && name !== 'HEAD' ? name : 'o ramo atual do projeto';
        throw new WorktreeRefusedError(
          `o ramo ${worktree.branch} tem ${pending} commit(s) que ainda não entraram em ${into}: faça o merge (ou descarte à mão) e peça de novo (nada foi removido)`,
        );
      }

      if (present) await ok(git, ['worktree', 'remove', '--', dir], root, 'não consegui remover a pasta do ramo isolado', GIT_LONG_TIMEOUT_MS);
      else await run(git, ['worktree', 'prune'], root);
      const exists = await run(git, ['rev-parse', '--verify', '-q', `refs/heads/${worktree.branch}`], root);
      if (exists.ok) await ok(git, ['branch', '-d', '--', worktree.branch], root, `a pasta saiu, mas não consegui apagar o ramo ${worktree.branch}`);
    },
  };
}
