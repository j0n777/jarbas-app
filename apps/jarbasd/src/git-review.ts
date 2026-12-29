import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isInside, normalizeRoot, realResolve } from '@jarbas/core';
import { resolveExecutable } from '@jarbas/platform';
import {
  GIT_CARD_TTL_MS,
  GIT_DIFF_FILE_MAX,
  GIT_DIFF_TOTAL_MAX,
  GIT_STATUS_FILES_MAX,
  isProtectedBranch,
  type GitCard,
  type GitCommitResult,
  type GitDiff,
  type GitDiffFile,
  type GitDraft,
  type GitFile,
  type GitHiddenReason,
  type GitPrResult,
  type GitPushResult,
  type GitStatus,
  type Project,
  type SessionInfo,
} from '@jarbas/protocol';
import { type GitRun, makeRunner, runGit } from './worktrees';

/*
 * Fase 4 (items 3 and 4): the diff panel and Commit / Push / PR of a session's folder. Everything goes through `execFile` with
 * fixed argument lists (no shell, a minimal environment, `--` before every path or name, literal pathspecs), only in the folder
 * of a session whose project is registered and is a git repository (the isolated worktree when it has one). Nothing here forces
 * anything: no `--force`, no `--no-verify`, no `--amend`. A push and a PR happen in two steps (a card, then its one-time id).
 * Docs: https://git-scm.com/docs/git-status (porcelain v2), https://git-scm.com/docs/git-commit, https://git-scm.com/docs/git-push,
 * https://cli.github.com/manual/gh_pr_create
 */

/** Under the desktop's 120 s wait for these requests, so the daemon always answers (and stops git) before the window gives up. */
const GIT_LONG_MS = 110_000;
const GH_MS = 100_000;
/** Files whose diff one call reads at most (the rest of the status stays listed, their diff is asked by name). */
const DIFF_FILES_MAX = 60;
/** What the drafter reads, together: the file list and a cut of the diff (the diff is untrusted). */
const DRAFT_INPUT_MAX = 12_000;
/** Each file's share of that, so one huge file never crowds the others out. */
const DRAFT_FILE_MAX = 2_500;
const DRAFT_TITLE_MAX = 72;
const DRAFT_BODY_MAX = 4_000;
/** An untracked file is read this much, at most (counting lines, showing the start). */
const UNTRACKED_READ_MAX = 200_000;
const NAMES_SHOWN = 8;
const STATE_ARGS = ['-c', 'core.fsmonitor=false', '--literal-pathspecs', '--no-optional-locks'];

export class GitReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitReviewError';
  }
}

const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker', 'secrets', '.secrets']);
const SECRET_FILES = [
  /^\.env(\..*)?$/i,
  /\.env$/i,
  /\.(pem|key|p8|p12|pfx|asc|jks|keystore|kdbx|tfvars)$/i,
  /\.tfstate(\.backup)?$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)/i,
  /^(credentials|\.envrc|\.npmrc|\.pypirc|\.dockercfg|\.netrc|\.git-credentials|\.pgpass|\.htpasswd)$/i,
  /^(token|auth)\.json$/i,
  /^kubeconfig(\.[^.]+)?$/i,
  /^secrets?\./i,
  /secrets?.*\.json$/i,
  /credentials.*\.json$/i,
  /adminsdk.*\.json$/i,
  /^service[-_]?account.*\.json$/i,
];
/** `.env.example` and friends carry no secret: they are meant to be committed. */
const SECRET_EXEMPT = /^\.env(\.[^.]+)*\.(example|sample|template|dist)$/i;
/** A private key block inside a file, whatever its name. */
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
/** How much of a file is searched for it (and what the status reads of every file shown). */
const SCAN_MAX = 1024 * 1024;

/** A name that looks like a secret (.env, a key, credentials): never staged, committed nor read into a diff. */
export function looksSecret(file: string): boolean {
  const parts = file.split(/[\\/]/);
  if (parts.slice(0, -1).some((d) => SECRET_DIRS.has(d.toLowerCase()))) return true;
  const base = parts[parts.length - 1] ?? '';
  if (SECRET_EXEMPT.test(base)) return false;
  return SECRET_FILES.some((re) => re.test(base));
}

/** Branch names the daemon hands to git: no leading `-` or `+`, no `:`, whitespace, control characters or ref syntax. */
// eslint-disable-next-line no-control-regex
const BRANCH = /^[^\s\x00-\x1f\x7f~^:?*[\\+-][^\s\x00-\x1f\x7f~^:?*[\\]{0,199}$/u;
export const safeBranch = (b: string): boolean => BRANCH.test(b) && !b.includes('..') && !b.includes('@{') && !b.endsWith('/') && !b.endsWith('.') && !b.endsWith('.lock');

/** What the user sees of git's text: control characters out, bounded. */
// eslint-disable-next-line no-control-regex
const plain = (t: string, max: number): string => t.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(0, max);
/** `plain` and every whitespace run (newline, tab...) collapsed to one space: a displayed path cannot forge extra lines. */
const oneLine = (t: string, max: number): string => plain(t, max).replace(/\s+/g, ' ');
const lastLine = (text: string): string => plain((text.split(/\r?\n/).reverse().find((l) => l.trim() !== '') ?? '').trim(), 300);
const shown = (names: readonly string[]): string => {
  const head = names.slice(0, NAMES_SHOWN).map((n) => plain(n, 120)).join(', ');
  return names.length > NAMES_SHOWN ? `${head} e mais ${names.length - NAMES_SHOWN}` : head;
};
/**
 * A remote URL as the card shows it: no user, password, query or fragment. A URL that does not parse is cut after the LAST "@" of its
 * authority (the part before the first "/" after the scheme); the scp-like `git@host:owner/repo` stays as it is (no secret in it).
 */
export function noUserinfo(url: string): string {
  const raw = plain(url.trim(), 300);
  const m = /^([a-z][a-z0-9+.-]*:\/\/)(.*)$/i.exec(raw);
  if (!m) return raw;
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    const rest = m[2]!;
    const slash = rest.indexOf('/');
    const auth = slash < 0 ? rest : rest.slice(0, slash);
    const at = auth.lastIndexOf('@');
    return `${m[1]}${at < 0 ? rest : rest.slice(at + 1)}`.replace(/[?#].*$/s, '');
  }
}

/** `owner/name` of a github.com remote (https, ssh or scp-like form); undefined for anything else. */
export function githubRepo(url: string): string | undefined {
  const clean = url.trim();
  let hostAndPath: string | undefined;
  const scp = /^(?:[\w.-]+@)?github\.com:(?!\/\/)(.+)$/i.exec(clean);
  if (scp) hostAndPath = scp[1];
  else {
    try {
      const u = new URL(clean);
      if (['https:', 'http:', 'ssh:', 'git:'].includes(u.protocol) && u.hostname.toLowerCase() === 'github.com') hostAndPath = u.pathname.replace(/^\/+/, '');
    } catch {
      return undefined;
    }
  }
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(hostAndPath ?? '');
  return m && !m[1]!.startsWith('-') && m[2] !== '' ? `${m[1]}/${m[2]}` : undefined;
}

export interface GitDrafter {
  (excerpt: string, cfg: { workDir: string }): Promise<string>;
}

export interface GitReviewOptions {
  dataDir: string;
  projects: { findByCanonical(root: string): Project | undefined };
  sessions: { get(id: string): SessionInfo | undefined };
  /** The confined `claude -p` that drafts the message; undefined (or a failure): the message is built from the file list. */
  draft?: () => GitDrafter | undefined;
  /** Where the drafter runs (an empty dedicated folder). */
  workDir?: () => string;
  /** Default: `git` from PATH. Undefined: git is missing. */
  resolveGit?: () => Promise<string | undefined>;
  /** Default: `gh` from PATH. Undefined: the GitHub CLI is missing. */
  resolveGh?: () => Promise<string | undefined>;
  run?: GitRun;
  runGh?: GitRun;
  /** Audit: ids and counts only, never a message, a title or a diff. */
  audit?: (action: string, detail: Record<string, unknown>) => void;
  now?: () => number;
  log?: (message: string, detail?: Record<string, unknown>) => void;
  tmpDir?: () => string;
  /** Timeout of commit and push (default 110 s); a shorter one is for tests. */
  timeoutMs?: number;
}

interface Ctx {
  sessionId: string;
  dir: string;
  isolated: boolean;
  git: string;
}

interface Probe {
  state: 'missing' | 'link' | 'special' | 'outside' | 'file';
  nlink: number;
  size: number;
  head: Buffer;
}
interface Untracked {
  text: string;
  binary: boolean;
  lines: number;
  link: boolean;
  cut: boolean;
}

interface Snapshot {
  status: GitStatus;
  head: string | null;
  /** Why a file flagged `secret` stays out of the diff and the commit (PT-BR). */
  why: Map<string, string>;
}

const WHY_NAME = 'o nome parece de um segredo (chave, .env, credenciais): não entra no commit';
const WHY_CONTENT = 'o conteúdo tem uma chave privada: não entra no commit';
const WHY_OUTSIDE = 'o caminho sai da pasta do projeto (link simbólico ou junção): não entra no commit';
const WHY_HARDLINK = 'o arquivo tem mais de um link físico (pode apontar para fora da pasta): não entra no commit';

/** Runs `fn` over the items, `n` at a time. */
async function mapLimit<T>(items: readonly T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]!);
    }),
  );
}

interface PendingCard {
  action: 'push' | 'pr';
  sessionId: string;
  branch: string;
  head: string;
  /** What the card showed and the click confirms: direct / title+body+draft digest. */
  bind: string;
  expiresAt: number;
}

/** The GitHub CLI reads the user's login from its own config or these variables. */
const GH_ENV_ALLOW = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME'];
const runGhDefault: GitRun = makeRunner(GH_ENV_ALLOW, { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' });

const digest = (...parts: string[]): string => createHash('sha256').update(parts.join('\0')).digest('hex');

/** What the brain reads of a session's changes: at most this much text (the list and one diff together). */
const BRAIN_VIEW_MAX = 8 * 1024;
/** The diff's share of it (the header and the note take the rest). */
const BRAIN_DIFF_MAX = 6 * 1024;
const KIND_WORD: Record<GitFile['kind'], string> = { M: 'modificado', A: 'novo', D: 'removido', U: 'conflito' };
/** One answer for a file that is hidden, does not exist or is not among the changes: a guessed name confirms nothing. */
const BRAIN_NOT_FOUND = 'o arquivo não está entre as mudanças visíveis (ou está oculto pelo filtro de segredos)';

export type BrainViewResult = { ok: true; text: string } | { ok: false; reason: string };

export interface GitReview {
  /**
   * For the brain: the list of the visible changes (kind and lines) and, with `file` (an exact path of that list), its diff. Everything the
   * secret filters hide (by name, by content or by leaving the folder) is absent, not even named; only how many were left out is said.
   */
  brainView(sessionId: string, file?: string): Promise<BrainViewResult>;
  status(sessionId: string): Promise<GitStatus>;
  diff(sessionId: string, paths?: readonly string[]): Promise<GitDiff>;
  draft(sessionId: string, paths?: readonly string[]): Promise<GitDraft>;
  commit(sessionId: string, message: string, paths?: readonly string[]): Promise<GitCommitResult>;
  push(sessionId: string, o: { cardId?: string; direto?: true }): Promise<{ card: GitCard } | GitPushResult>;
  pr(sessionId: string, o: { title: string; body: string; draft?: true; cardId?: string }): Promise<{ card: GitCard } | GitPrResult>;
}

export function createGitReview(o: GitReviewOptions): GitReview {
  const run = o.run ?? runGit;
  const runGh = o.runGh ?? runGhDefault;
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const audit = o.audit ?? (() => {});
  const longMs = o.timeoutMs ?? GIT_LONG_MS;
  const worktreesBase = path.join(o.dataDir, 'worktrees');
  const cards = new Map<string, PendingCard>();

  const gitPath = async (): Promise<string> => {
    const git = await (o.resolveGit ? o.resolveGit() : resolveExecutable('git'));
    if (!git) throw new GitReviewError('o git não está instalado neste computador (não está no PATH): instale o git e tente de novo');
    return git;
  };

  /** One git call in the session's folder; the state-reading options go first, then the fixed arguments. */
  const g = (ctx: Ctx, args: string[], timeoutMs?: number) => run(ctx.git, [...STATE_ARGS, ...args], ctx.dir, timeoutMs);
  const gOk = async (ctx: Ctx, args: string[], what: string, timeoutMs?: number): Promise<string> => {
    const r = await g(ctx, args, timeoutMs);
    if (!r.ok) throw new GitReviewError(`${what}: ${lastLine(r.stderr) || 'o git falhou'}`);
    return r.stdout;
  };

  /** The folder the session works in, after every check that it is the registered project's own git repository. */
  const context = async (sessionId: string): Promise<Ctx> => {
    const session = o.sessions.get(sessionId);
    if (!session) throw new GitReviewError('a sessão não existe mais');
    const project = o.projects.findByCanonical(session.projectRoot);
    if (!project) throw new GitReviewError('só vale para uma sessão de um projeto registrado');
    let dir: string;
    let isolated = false;
    if (session.worktree) {
      dir = path.resolve(session.worktree.path);
      // a stored row is never trusted blindly: only a folder strictly under the Jarbas worktrees
      if (!isInside(worktreesBase, dir) || normalizeRoot(dir) === normalizeRoot(worktreesBase)) {
        throw new GitReviewError('o ramo isolado registrado não é um dos criados pelo Jarbas');
      }
      if (!fs.existsSync(dir)) throw new GitReviewError('a pasta do ramo isolado não existe mais');
      isolated = true;
    } else {
      dir = project.realRoot;
      if (!fs.existsSync(dir)) throw new GitReviewError(`a pasta do projeto não existe mais: ${plain(dir, 300)}`);
    }
    const git = await gitPath();
    const inside = await run(git, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], dir);
    const [flag, top] = inside.ok ? inside.stdout.split(/\r?\n/) : [];
    if (flag?.trim() !== 'true') throw new GitReviewError('esta pasta não é um repositório git');
    if (!top || normalizeRoot(realResolve(top.trim())) !== normalizeRoot(realResolve(dir))) {
      throw new GitReviewError('a pasta da sessão não é a raiz do repositório git: registre a pasta da raiz');
    }
    return { sessionId, dir, isolated, git };
  };

  // ------------------------------------------------------------------ status

  /** What one file is, and its start (up to SCAN_MAX bytes), read asynchronously. Never reads through a link or out of the folder. */
  const probe = async (dir: string, rel: string): Promise<Probe> => {
    const abs = path.join(dir, rel);
    const none = { nlink: 0, size: 0, head: Buffer.alloc(0) };
    try {
      const st = await fs.promises.lstat(abs);
      if (st.isSymbolicLink()) return { ...none, state: 'link' };
      if (!st.isFile()) return { ...none, state: 'special' };
      // never read through a link (or a junction) in a parent folder that leaves the folder
      if (!isInside(realResolve(dir), realResolve(abs))) return { ...none, state: 'outside' };
      const fh = await fs.promises.open(abs, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, SCAN_MAX));
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        return { state: 'file', nlink: st.nlink, size: st.size, head: buf.subarray(0, bytesRead) };
      } finally {
        await fh.close();
      }
    } catch (err) {
      return { ...none, state: (err as { code?: string }).code === 'ENOENT' ? 'missing' : 'special' };
    }
  };

  /** Lines of an untracked file's start, or why it is not text. */
  const textOf = (p: Probe): Untracked => {
    if (p.state === 'link') return { text: '', binary: false, lines: 1, link: true, cut: false };
    if (p.state !== 'file' || p.nlink > 1) return { text: '', binary: true, lines: 0, link: false, cut: false };
    const head = p.head.subarray(0, UNTRACKED_READ_MAX);
    if (head.subarray(0, 8000).includes(0)) return { text: '', binary: true, lines: 0, link: false, cut: false };
    const text = head.toString('utf8');
    const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    return { text, binary: false, lines, link: false, cut: p.size > UNTRACKED_READ_MAX };
  };
  const readUntracked = async (ctx: Ctx, rel: string): Promise<Untracked> => textOf(await probe(ctx.dir, rel));

  const defaultBranchOf = async (ctx: Ctx): Promise<string | null> => {
    const sym = await g(ctx, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']);
    if (sym.ok) {
      const name = sym.stdout.trim().replace(/^origin\//, '');
      if (safeBranch(name)) return name;
    }
    for (const name of ['main', 'master']) {
      if ((await g(ctx, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${name}`])).ok) return name;
    }
    for (const name of ['main', 'master']) {
      if ((await g(ctx, ['rev-parse', '--verify', '-q', `refs/heads/${name}`])).ok) return name;
    }
    return null;
  };

  const snapshot = async (ctx: Ctx): Promise<Snapshot> => {
    const out = await gOk(ctx, ['status', '--porcelain=v2', '--branch', '-z', '--no-renames', '--untracked-files=all'], 'não consegui ler o estado do git');
    let head: string | null = null;
    let branch: string | null = null;
    let upstream: string | null = null;
    let ahead = 0;
    let behind = 0;
    const files = new Map<string, GitFile>();
    for (const tok of out.split('\0')) {
      if (tok === '') continue;
      if (tok.startsWith('# ')) {
        const [key, ...rest] = tok.slice(2).split(' ');
        const val = rest.join(' ');
        if (key === 'branch.oid') head = val === '(initial)' ? null : val;
        else if (key === 'branch.head') branch = val === '(detached)' ? null : val;
        else if (key === 'branch.upstream') upstream = val;
        else if (key === 'branch.ab') {
          const m = /^\+(\d+) -(\d+)$/.exec(val);
          if (m) {
            ahead = Number(m[1]);
            behind = Number(m[2]);
          }
        }
        continue;
      }
      const kind = tok[0];
      let p: string;
      let xy = '';
      if (kind === '?') {
        p = tok.slice(2);
        files.set(p, { path: p, staged: false, unstaged: false, untracked: true, kind: 'A', added: null, removed: null, binary: false, secret: looksSecret(p) });
        continue;
      }
      if (kind === '1') {
        const f = tok.split(' ');
        xy = f[1] ?? '..';
        p = f.slice(8).join(' ');
      } else if (kind === 'u') {
        const f = tok.split(' ');
        p = f.slice(10).join(' ');
        files.set(p, { path: p, staged: true, unstaged: true, untracked: false, kind: 'U', added: null, removed: null, binary: false, secret: looksSecret(p) });
        continue;
      } else continue; // '!' ignored files and anything unknown
      const x = xy[0] ?? '.';
      const y = xy[1] ?? '.';
      const k: GitFile['kind'] = x === 'A' ? 'A' : x === 'D' || y === 'D' ? 'D' : 'M';
      files.set(p, { path: p, staged: x !== '.', unstaged: y !== '.', untracked: false, kind: k, added: null, removed: null, binary: false, secret: looksSecret(p) });
    }
    // line counts of what git tracks (`-z`: "added\tremoved\tpath\0"); "-" for a binary
    const base = head !== null ? ['HEAD'] : ['--cached'];
    const num = await g(ctx, ['diff', ...base, '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color']);
    if (num.ok) {
      for (const entry of num.stdout.split('\0')) {
        const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(entry);
        const f = m ? files.get(m[3]!) : undefined;
        if (!m || !f) continue;
        if (m[1] === '-') f.binary = true;
        else {
          f.added = Number(m[1]);
          f.removed = Number(m[2]);
        }
      }
    }
    const all = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
    // only the files the answer lists are read (the rest of a huge status costs nothing)
    const listed = all.slice(0, GIT_STATUS_FILES_MAX);
    const why = new Map<string, string>();
    for (const f of listed) {
      if (!f.secret) continue;
      f.hidden = 'name';
      why.set(f.path, WHY_NAME);
    }
    await mapLimit(
      listed.filter((f) => !f.secret && f.kind !== 'D'),
      16,
      async (f) => {
        const p = await probe(ctx.dir, f.path);
        const hide = (reason: string, hidden: GitHiddenReason): void => {
          f.secret = true;
          f.hidden = hidden;
          why.set(f.path, reason);
        };
        if (p.state === 'outside') return hide(WHY_OUTSIDE, 'link');
        // a tracked file swapped for a hardlink (or a link) to something else shows that other file's content: hide it too
        if (p.state === 'file' && p.nlink > 1) return hide(WHY_HARDLINK, 'link');
        if (!f.untracked && p.state === 'link') return hide(WHY_HARDLINK, 'link');
        if (p.state === 'file' && PRIVATE_KEY.test(p.head.toString('latin1'))) return hide(WHY_CONTENT, 'content');
        if (!f.untracked) return;
        const u = textOf(p);
        if (u.binary) f.binary = true;
        else {
          f.added = u.lines;
          f.removed = 0;
        }
      },
    );
    const remotes = await run(ctx.git, ['remote'], ctx.dir);
    const status: GitStatus = {
      folder: ctx.dir,
      isolated: ctx.isolated,
      branch,
      hasCommits: head !== null,
      upstream,
      ahead,
      behind,
      defaultBranch: await defaultBranchOf(ctx),
      files: listed,
      truncated: all.length > GIT_STATUS_FILES_MAX,
      hasOrigin: remotes.ok && remotes.stdout.split(/\r?\n/).some((r) => r.trim() === 'origin'),
    };
    return { status, head, why };
  };

  /** The files a request names (exact paths of the status), or all of them. A name git does not list as changed is refused. */
  const pick = (status: GitStatus, paths: readonly string[] | undefined): GitFile[] => {
    if (paths === undefined) return status.files;
    const byPath = new Map(status.files.map((f) => [f.path, f]));
    const out: GitFile[] = [];
    for (const p of new Set(paths)) {
      if (p.includes('\0')) throw new GitReviewError('nome de arquivo inválido');
      const f = byPath.get(p);
      if (!f) throw new GitReviewError(`o arquivo não está entre as mudanças: ${plain(p, 200)}`);
      out.push(f);
    }
    return out;
  };

  // ------------------------------------------------------------------ diff

  const cutAt = (text: string, max: number): { text: string; cut: boolean } => {
    if (text.length <= max) return { text, cut: false };
    const at = text.lastIndexOf('\n', max);
    return { text: text.slice(0, at > max / 2 ? at : max), cut: true };
  };

  const addedDiff = (f: GitFile, u: Untracked): string => {
    const header = `diff --git a/${f.path} b/${f.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${f.path}\n`;
    if (u.link) return `${header}@@ -0,0 +1 @@\n+(link simbólico: o destino não é lido)\n`;
    const lines = u.text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return `${header}@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
  };

  const diffOf = async (ctx: Ctx, files: readonly GitFile[], head: string | null, totalMax = GIT_DIFF_TOTAL_MAX, fileMax = GIT_DIFF_FILE_MAX): Promise<GitDiff> => {
    const out: GitDiffFile[] = [];
    let total = 0;
    let truncated = false;
    for (const f of files) {
      const entry = { path: f.path, diff: '', binary: f.binary, secret: f.secret, ...(f.hidden !== undefined ? { hidden: f.hidden } : {}), truncated: false, omitted: false };
      if (f.secret || f.binary) {
        out.push(entry);
        continue;
      }
      if (total >= totalMax) {
        out.push({ ...entry, omitted: true });
        truncated = true;
        continue;
      }
      let text: string;
      let cut = false;
      if (f.untracked) {
        const u = await readUntracked(ctx, f.path);
        if (u.binary) {
          out.push({ ...entry, binary: true });
          continue;
        }
        text = addedDiff(f, u);
        cut = u.cut;
      } else {
        const base = head !== null ? ['HEAD'] : ['--cached'];
        const r = await g(ctx, ['diff', ...base, '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', '--', f.path]);
        if (r.ok) text = r.stdout;
        else if (r.overflow && r.stdout) {
          // more than the buffer: what was read is the head of the diff, which is all that is shown anyway
          text = r.stdout;
          cut = true;
        } else {
          out.push({ ...entry, omitted: true });
          truncated = true;
          continue;
        }
      }
      // a private key in the text (a changed line, or one that was removed) is never shown, whatever the file is called
      if (PRIVATE_KEY.test(text)) {
        out.push({ ...entry, secret: true, hidden: 'content' });
        continue;
      }
      if (/^Binary files .* differ$/m.test(text) || /^GIT binary patch$/m.test(text)) {
        out.push({ ...entry, binary: true });
        continue;
      }
      const room = Math.min(fileMax, totalMax - total);
      const c = cutAt(text, room);
      if (c.cut || cut) truncated = true;
      total += c.text.length;
      out.push({ ...entry, diff: c.text, truncated: c.cut || cut });
    }
    return { files: out, truncated };
  };

  // ------------------------------------------------------------------ draft

  const fallbackDraft = (files: readonly GitFile[]): { title: string; body: string } => {
    const names = files.map((f) => path.posix.basename(f.path.replace(/\\/g, '/')));
    const allNew = files.length > 0 && files.every((f) => f.kind === 'A');
    const allGone = files.length > 0 && files.every((f) => f.kind === 'D');
    const verb = allNew ? 'add' : allGone ? 'remove' : 'update';
    const list = names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');
    const title = `chore: ${verb} ${files.length === 0 ? 'files' : list}`.slice(0, DRAFT_TITLE_MAX);
    const lines = files.slice(0, 30).map((f) => `- ${f.kind === 'A' ? 'add' : f.kind === 'D' ? 'remove' : 'change'} ${plain(f.path, 200)}${f.added !== null ? ` (+${f.added} -${f.removed ?? 0})` : ''}`);
    const more = files.length > 30 ? `\n- and ${files.length - 30} more files` : '';
    return { title, body: lines.join('\n') + more };
  };

  /** The model's raw text as a title (one line) and a body; plain text only, no fences. Undefined when there is no title. */
  const parseDraft = (raw: string): { title: string; body: string } | undefined => {
    const cleaned = plain(raw.replace(/\r\n?/g, '\n'), 20_000)
      .split('\n')
      .filter((l) => !/^\s*```/.test(l));
    const first = cleaned.findIndex((l) => l.trim() !== '');
    if (first < 0) return undefined;
    const title = cleaned[first]!.trim().replace(/^#+\s*/, '').slice(0, DRAFT_TITLE_MAX).trim();
    if (title === '') return undefined;
    const body = cleaned.slice(first + 1).join('\n').trim().slice(0, DRAFT_BODY_MAX);
    return { title, body };
  };

  const buildExcerpt = (files: readonly GitFile[], diff: GitDiff): string => {
    const stat = files
      .map((f) => `${f.kind} ${plain(f.path, 200)}${f.secret ? ' (nome de segredo: conteúdo omitido)' : f.binary ? ' (binário)' : f.added !== null ? ` (+${f.added} -${f.removed ?? 0})` : ''}`)
      .join('\n');
    const head = `Arquivos alterados (${files.length}):\n${stat}`.slice(0, Math.floor(DRAFT_INPUT_MAX / 3));
    const room = DRAFT_INPUT_MAX - head.length - 40;
    const body = diff.files.map((d) => d.diff).filter((d) => d !== '').join('\n');
    return `${head}\n\nDiff (cortado):\n${body.slice(0, Math.max(0, room))}`;
  };

  // ------------------------------------------------------------------ cards

  const prune = (): void => {
    const t = now();
    for (const [id, c] of cards) if (c.expiresAt <= t) cards.delete(id);
  };
  const newCard = (c: Omit<PendingCard, 'expiresAt'>, view: Omit<GitCard, 'cardId' | 'expiresAt' | 'action' | 'branch'>): GitCard => {
    prune();
    const cardId = randomBytes(16).toString('hex');
    const expiresAt = now() + GIT_CARD_TTL_MS;
    cards.set(cardId, { ...c, expiresAt });
    return { cardId, action: c.action, branch: c.branch, expiresAt, ...view };
  };
  /** The card's one-time id: used up here, and only valid for the very same session, branch, HEAD and content the card showed. */
  const consume = (cardId: string, c: Omit<PendingCard, 'expiresAt'>): void => {
    prune();
    const got = cards.get(cardId);
    cards.delete(cardId);
    if (!got || got.action !== c.action) throw new GitReviewError('a confirmação expirou ou não existe: peça de novo e confirme o cartão');
    if (got.sessionId !== c.sessionId || got.branch !== c.branch || got.head !== c.head || got.bind !== c.bind) {
      throw new GitReviewError('algo mudou desde que o cartão foi mostrado (ramo, commit ou texto): peça de novo e confirme o novo cartão');
    }
  };

  const commitsToSend = async (ctx: Ctx): Promise<number> => {
    const r = await g(ctx, ['rev-list', '--count', 'HEAD', '--not', '--remotes=origin']);
    const n = r.ok ? Number.parseInt(r.stdout.trim(), 10) : Number.NaN;
    return Number.isFinite(n) ? n : 0;
  };

  /** Where origin fetches from and pushes to, as git resolves them now (raw: bound into a card, never shown as is). */
  const remoteInfo = async (ctx: Ctx): Promise<{ fetchUrls: string[]; pushUrls: string[]; view: string }> => {
    const list = async (extra: string[]): Promise<string[]> => {
      const r = await g(ctx, ['remote', 'get-url', '--all', ...extra, 'origin']);
      return r.ok ? r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '') : [];
    };
    const fetchUrls = await list([]);
    const pushUrls = await list(['--push']);
    return { fetchUrls, pushUrls, view: noUserinfo(pushUrls[0] ?? fetchUrls[0] ?? 'origin') };
  };

  /** The branch a PR is based on: never a PR from it. */
  const isDefaultBranch = (st: GitStatus, branch: string): boolean => branch === 'main' || branch === 'master' || branch === st.defaultBranch;
  /** Branches a push needs the explicit "direto" for: those plus the usual shared lines (develop, trunk, release...). */
  const isProtected = (st: GitStatus, branch: string): boolean => isProtectedBranch(branch, st.defaultBranch);

  const withTmp = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
    const dir = fs.mkdtempSync(path.join(o.tmpDir?.() ?? os.tmpdir(), 'jarbas-git-'));
    try {
      return await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  /** "name1\0name2\0": the pathspec list for `--pathspec-from-file` (no quoting, no argument-length limit). */
  const pathFile = (dir: string, paths: readonly string[]): string => {
    const file = path.join(dir, 'paths');
    fs.writeFileSync(file, paths.map((p) => `${p}\0`).join(''));
    return file;
  };

  // ------------------------------------------------------------------ the service

  return {
    async brainView(sessionId, file) {
      try {
        const ctx = await context(sessionId);
        const { status, head } = await snapshot(ctx);
        // `secret` is every reason a file is hidden (name, content, link, outside the folder): none of them reaches the brain
        const visible = status.files.filter((f) => !f.secret);
        const hidden = status.files.length - visible.length;
        const where = ctx.isolated ? 'ramo isolado' : 'pasta do projeto';
        const header = `${where} | ramo: ${status.branch === null ? '(solto)' : plain(status.branch, 200)} | ${visible.length} arquivo(s) mudado(s)${status.truncated ? ' (lista cortada)' : ''}`;
        const hiddenNote = hidden > 0 ? `\n(${hidden} arquivo(s) oculto(s) pelo filtro de segredos: não aparecem)` : '';
        audit('git_brain_view', { sessionId, files: visible.length, hidden, diff: file !== undefined });
        if (file === undefined) {
          if (visible.length === 0) return { ok: true, text: `${header}\nsem mudanças${hiddenNote}` };
          const lines = visible.slice(0, DIFF_FILES_MAX).map((f) => `- ${oneLine(f.path, 300)} | ${KIND_WORD[f.kind]}${f.binary ? ' | binário' : f.added !== null ? ` | +${f.added} -${f.removed ?? 0}` : ''}`);
          return { ok: true, text: cutAt(`${header}\n${lines.join('\n')}${hiddenNote}`, BRAIN_VIEW_MAX).text };
        }
        const f = visible.find((x) => x.path === file);
        if (!f) return { ok: false, reason: BRAIN_NOT_FOUND };
        const d = (await diffOf(ctx, [f], head, BRAIN_DIFF_MAX, BRAIN_DIFF_MAX)).files[0];
        // a private key that showed up only in the diff hides the file too
        if (!d || d.secret) return { ok: false, reason: BRAIN_NOT_FOUND };
        const body = d.binary ? '(arquivo binário: sem diff)' : d.omitted ? '(diff indisponível)' : `${d.diff}${d.truncated ? '\n(diff cortado)' : ''}`;
        return { ok: true, text: cutAt(`${header}\n${oneLine(f.path, 300)} | ${KIND_WORD[f.kind]}\n${body}`, BRAIN_VIEW_MAX).text };
      } catch (err) {
        if (err instanceof GitReviewError) return { ok: false, reason: err.message };
        throw err;
      }
    },

    async status(sessionId) {
      const ctx = await context(sessionId);
      return (await snapshot(ctx)).status;
    },

    async diff(sessionId, paths) {
      const ctx = await context(sessionId);
      const { status, head } = await snapshot(ctx);
      const files = paths === undefined ? status.files.slice(0, DIFF_FILES_MAX) : pick(status, paths).slice(0, DIFF_FILES_MAX);
      const d = await diffOf(ctx, files, head);
      return paths === undefined && status.files.length > DIFF_FILES_MAX ? { ...d, truncated: true } : d;
    },

    async draft(sessionId, paths) {
      const ctx = await context(sessionId);
      const { status, head } = await snapshot(ctx);
      const files = pick(status, paths);
      if (files.length === 0) throw new GitReviewError('não há mudanças para descrever');
      const fb = fallbackDraft(files);
      const drafter = o.draft?.();
      let result: GitDraft = { ...fb, source: 'automatico' };
      if (drafter) {
        try {
          // secret-like files and binaries contribute their names only; the diff is cut to fit and is untrusted text for the model
          const diff = await diffOf(ctx, files.slice(0, DIFF_FILES_MAX), head, DRAFT_INPUT_MAX, DRAFT_FILE_MAX);
          const raw = await drafter(buildExcerpt(files, diff), { workDir: o.workDir ? o.workDir() : os.tmpdir() });
          const parsed = parseDraft(raw);
          if (parsed) result = { ...parsed, source: 'cerebro' };
        } catch (err) {
          log('git: o cérebro não escreveu a mensagem; usando a lista de arquivos', { error: err instanceof Error ? err.name : 'erro' });
        }
      }
      audit('git_draft', { sessionId, files: files.length, source: result.source });
      return result;
    },

    async commit(sessionId, message, paths) {
      const ctx = await context(sessionId);
      const { status, why } = await snapshot(ctx);
      if (status.branch === null) throw new GitReviewError('o git está com o HEAD solto (sem ramo): crie ou troque para um ramo antes de fazer o commit');
      const text = message.replace(/\r\n?/g, '\n').replace(/\0/g, '').trim();
      if (text === '') throw new GitReviewError('a mensagem do commit está vazia');
      const chosen = pick(status, paths);
      if (chosen.some((f) => f.kind === 'U')) throw new GitReviewError('há conflito de merge: resolva os conflitos antes de fazer o commit');
      const skipped = chosen.filter((f) => f.secret).map((f) => ({ path: f.path, reason: why.get(f.path) ?? WHY_NAME }));
      const take = chosen.filter((f) => !f.secret);
      if (take.length === 0) {
        throw new GitReviewError(
          skipped.length > 0 ? `nenhum arquivo para o commit: ${shown(skipped.map((s) => s.path))} parece(m) segredo (não entram)` : 'não há mudanças para o commit',
        );
      }
      // the commit holds exactly the chosen files, whatever else sits in the index
      const everything = !status.truncated && take.length === status.files.length;
      const warnings: string[] = [];
      if (skipped.length > 0) warnings.push(`deixei de fora ${skipped.length} arquivo(s) que parecem segredo ou saem da pasta do projeto: ${shown(skipped.map((s) => s.path))}`);
      await withTmp(async (tmp) => {
        const list = pathFile(tmp, take.map((f) => f.path));
        const msgFile = path.join(tmp, 'message');
        fs.writeFileSync(msgFile, `${text}\n`);
        await gOk(ctx, ['add', '-A', '--pathspec-from-file=' + list, '--pathspec-file-nul'], 'não consegui preparar os arquivos (git add)');
        // never `--no-verify` (the repository's hooks run) and never `--amend`; the author is the user's own git config
        const args = ['commit', '-F', msgFile, '--cleanup=whitespace'];
        if (!everything) args.push('--only', '--pathspec-from-file=' + list, '--pathspec-file-nul');
        const r = await g(ctx, args, longMs);
        if (!r.ok) {
          const why = lastLine(r.stderr);
          const ident = /tell me who you are|empty ident|unable to auto-detect email|user\.(name|email)/i.test(r.stderr);
          throw new GitReviewError(
            ident
              ? 'o git não sabe quem é você: configure user.name e user.email (git config --global user.name "Seu Nome") e tente de novo'
              : `o commit não foi feito: ${why || 'o git falhou'}`,
          );
        }
      });
      const sha = (await gOk(ctx, ['rev-parse', 'HEAD'], 'não consegui ler o commit novo')).trim();
      audit('git_commit', { sessionId, files: take.length, skipped: skipped.length });
      return { sha: sha.slice(0, 12), branch: status.branch, committed: take.length, skipped, warnings };
    },

    async push(sessionId, req) {
      const ctx = await context(sessionId);
      const { status, head } = await snapshot(ctx);
      const branch = status.branch;
      if (branch === null) throw new GitReviewError('o git está com o HEAD solto (sem ramo): não há o que enviar');
      if (head === null) throw new GitReviewError('o repositório ainda não tem nenhum commit');
      if (!safeBranch(branch)) throw new GitReviewError('o nome do ramo é incomum demais para o Jarbas enviar: renomeie o ramo');
      if (!status.hasOrigin) throw new GitReviewError('o repositório não tem o remoto "origin": adicione um (git remote add origin <url>) e tente de novo');
      const direct = isProtected(status, branch);
      if (direct) {
        if (ctx.isolated) throw new GitReviewError(`o ramo isolado está em "${plain(branch, 80)}", o ramo principal: o Jarbas não envia daí`);
        if (req.direto !== true) {
          throw new GitReviewError(`"${plain(branch, 80)}" é o ramo principal: o Jarbas não envia direto para ele. Troque para outro ramo, ou marque "enviar direto para ${plain(branch, 80)}" (pede o cartão)`);
        }
      }
      const commits = await commitsToSend(ctx);
      if (commits === 0) throw new GitReviewError('não há commits novos para enviar');
      // the card also binds where origin fetches from and pushes to: changing the remote after the card refuses the confirm
      const urls = await remoteInfo(ctx);
      const bind = digest('push', direct ? 'direto' : '', JSON.stringify([urls.fetchUrls, urls.pushUrls]));
      const key = { action: 'push' as const, sessionId, branch, head, bind };
      if (req.cardId === undefined) {
        const remote = urls.view;
        const text =
          `Enviar o ramo "${plain(branch, 80)}" (${commits} commit${commits === 1 ? '' : 's'}) para o remoto origin (${remote}).` +
          (direct ? ` Atenção: é o ramo principal, sem revisão.` : '') +
          ' O Jarbas nunca força o envio.';
        return { card: newCard(key, { remote, base: null, commits, direct, text }) };
      }
      consume(req.cardId, key);
      // `refs/heads/<b>:refs/heads/<b>`: that branch only (never another ref, never a tag of the same name, never forced)
      const spec = `refs/heads/${branch}:refs/heads/${branch}`;
      const r = await g(ctx, ['push', '-u', 'origin', '--', spec], longMs);
      if (!r.ok) {
        const why = lastLine(r.stderr);
        const hint = /rejected|non-fast-forward|fetch first|stale info/i.test(r.stderr) ? ' (o Jarbas nunca força: traga as mudanças do remoto com pull/rebase e tente de novo)' : '';
        throw new GitReviewError(`o envio não foi feito: ${why || 'o git falhou'}${hint}`);
      }
      audit('git_push', { sessionId, branch, commits, direct });
      return { branch, remote: 'origin', commits, summary: `Enviei ${commits} commit${commits === 1 ? '' : 's'} do ramo ${plain(branch, 80)} para o origin.` };
    },

    async pr(sessionId, req) {
      const ctx = await context(sessionId);
      const { status, head } = await snapshot(ctx);
      const branch = status.branch;
      if (branch === null || head === null) throw new GitReviewError('o git está com o HEAD solto ou sem commits: não há ramo para o pull request');
      if (!safeBranch(branch)) throw new GitReviewError('o nome do ramo é incomum demais para o Jarbas abrir o PR: renomeie o ramo');
      const base = status.defaultBranch;
      if (base === null || !safeBranch(base)) throw new GitReviewError('não descobri o ramo principal (origin/HEAD, main ou master) para ser a base do PR');
      if (isDefaultBranch(status, branch)) throw new GitReviewError(`o PR sai de um ramo de trabalho, e você está em "${plain(branch, 80)}", o ramo principal`);
      if (!status.hasOrigin) throw new GitReviewError('o repositório não tem o remoto "origin"');
      if (!(await g(ctx, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`])).ok) {
        throw new GitReviewError('o ramo ainda não foi enviado ao origin: use "Enviar (push)" primeiro');
      }
      const unsent = await g(ctx, ['rev-list', '--count', `refs/remotes/origin/${branch}..HEAD`, '--']);
      const pending = unsent.ok ? Number.parseInt(unsent.stdout.trim(), 10) : 0;
      if (pending > 0) throw new GitReviewError(`${pending} commit(s) ainda não foram enviados ao origin: use "Enviar (push)" antes de abrir o PR`);
      const title = plain(req.title.replace(/\s+/g, ' '), 256).trim();
      if (title === '') throw new GitReviewError('o título do PR está vazio');
      const body = plain(req.body.replace(/\r\n?/g, '\n'), 20_000).trim();
      const gh = await (o.resolveGh ? o.resolveGh() : resolveExecutable('gh'));
      if (!gh) throw new GitReviewError('o GitHub CLI (gh) não está instalado neste computador: instale-o (https://cli.github.com) e rode "gh auth login"');
      if (!(await runGh(gh, ['auth', 'status'], ctx.dir, GH_MS)).ok) {
        throw new GitReviewError('o GitHub CLI (gh) não está autenticado: rode "gh auth login" no terminal e tente de novo');
      }
      const urls = await remoteInfo(ctx);
      const repo = githubRepo(urls.fetchUrls[0] ?? '');
      if (repo === undefined) {
        throw new GitReviewError('o remoto "origin" não parece um repositório do GitHub (github.com/dono/nome): o Jarbas só abre PR no GitHub');
      }
      // the card binds the text, the repository, the base and where origin points: any change after it refuses the confirm
      const bind = digest('pr', title, body, req.draft === true ? 'rascunho' : '', base, repo, JSON.stringify([urls.fetchUrls, urls.pushUrls]));
      const key = { action: 'pr' as const, sessionId, branch, head, bind };
      if (req.cardId === undefined) {
        const remote = urls.view;
        const ahead = await g(ctx, ['rev-list', '--count', `refs/remotes/origin/${base}..HEAD`, '--']);
        const commits = ahead.ok ? Number.parseInt(ahead.stdout.trim(), 10) || 0 : 0;
        const text =
          `Abrir um pull request${req.draft === true ? ' (rascunho)' : ''} no GitHub: de "${plain(branch, 80)}" para "${plain(base, 80)}" ` +
          `(${commits} commit${commits === 1 ? '' : 's'}), no repositório ${repo} (remoto ${remote}), com o título "${title.slice(0, 120)}".`;
        return { card: newCard(key, { remote, base, commits, direct: false, text }) };
      }
      consume(req.cardId, key);
      const url = await withTmp(async (tmp) => {
        const bodyFile = path.join(tmp, 'body.md');
        fs.writeFileSync(bodyFile, body);
        // `--flag=value`: a title that starts with "-" is still its value. https://cli.github.com/manual/gh_pr_create
        const args = ['pr', 'create', `--title=${title}`, `--body-file=${bodyFile}`, `--repo=${repo}`, `--base=${base}`, `--head=${branch}`, ...(req.draft === true ? ['--draft'] : [])];
        const r = await runGh(gh, args, ctx.dir, GH_MS);
        if (!r.ok) throw new GitReviewError(`o PR não foi aberto: ${lastLine(r.stderr) || 'o gh falhou'}`);
        const line = r.stdout.split(/\r?\n/).reverse().find((l) => /^https:\/\/\S+$/.test(l.trim()));
        return line?.trim() ?? '';
      });
      audit('git_pr', { sessionId, branch, draft: req.draft === true });
      return { url: plain(url, 500), draft: req.draft === true };
    },
  };
}
