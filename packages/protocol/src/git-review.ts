import { z } from 'zod';

/*
 * Fase 4 (items 3 and 4): the project diff panel and the "Commit / Push / PR" flow of a session's folder. Every message is
 * control only (READ_ALLOWED does not list them). Every text that comes from git or from the model (file names, diff, branch,
 * the drafted message) is UNTRUSTED: clients show it as plain text only.
 */

/** Paths one request may name (a commit, a diff, a draft). */
export const GIT_PATHS_MAX = 500;
/** One path as git prints it. */
export const GIT_PATH_MAX = 1024;
export const GIT_COMMIT_MESSAGE_MAX = 10_000;
export const GIT_PR_TITLE_MAX = 256;
export const GIT_PR_BODY_MAX = 20_000;
/** What the answer to `git_status` lists at most; more is flagged `truncated`. */
export const GIT_STATUS_FILES_MAX = 500;
/** `git_diff`: bytes of one file's diff, and of all the diffs of one answer. */
export const GIT_DIFF_FILE_MAX = 60_000;
export const GIT_DIFF_TOTAL_MAX = 600_000;
/** A confirmation (the card of a push / PR) is valid this long, once. */
export const GIT_CARD_TTL_MS = 5 * 60_000;

/**
 * Branches the Jarbas never pushes to without the explicit "direto": the remote's own default branch (`defaultBranch`, when known)
 * and, with no network call to find it out, the usual names of a shared line of work.
 */
export function isProtectedBranch(branch: string, defaultBranch: string | null): boolean {
  return branch === defaultBranch || ['main', 'master', 'develop', 'dev', 'trunk', 'release'].includes(branch) || branch.startsWith('release/');
}

const sessionId = z.string().min(1).max(128);
const gitPath = z.string().min(1).max(GIT_PATH_MAX);
export const GitPaths = z.array(gitPath).min(1).max(GIT_PATHS_MAX);

/** Why a file stays out of the diff, the draft and the commit: its name, a private key inside it, or a path that leaves the project folder (link, junction, hard link). */
export const GitHiddenReason = z.enum(['name', 'content', 'link']);
export type GitHiddenReason = z.infer<typeof GitHiddenReason>;

export const GitFile = z.object({
  path: gitPath,
  /** In the index (`git add`) / changed in the working tree / not tracked yet. */
  staged: z.boolean(),
  unstaged: z.boolean(),
  untracked: z.boolean(),
  /** `M` changed, `A` added, `D` deleted, `U` conflict. */
  kind: z.enum(['M', 'A', 'D', 'U']),
  added: z.number().int().nonnegative().nullable(),
  removed: z.number().int().nonnegative().nullable(),
  binary: z.boolean(),
  /** The name looks like a secret (.env, a key): never staged, committed nor read into a diff by the daemon. */
  secret: z.boolean(),
  /** Additive: why `secret` is set (absent from an older daemon: the client falls back to `name`). Never the content. */
  hidden: GitHiddenReason.optional(),
});
export type GitFile = z.infer<typeof GitFile>;

export const GitStatus = z.object({
  /** The folder the git calls ran in (the isolated worktree, or the project's folder). */
  folder: z.string(),
  isolated: z.boolean(),
  /** null on a detached HEAD. */
  branch: z.string().nullable(),
  hasCommits: z.boolean(),
  upstream: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  /** The remote's own default branch (origin/HEAD), else main/master when one exists here; null when unknown. */
  defaultBranch: z.string().nullable(),
  files: z.array(GitFile),
  truncated: z.boolean(),
  /** `origin` exists (push and PR need it). */
  hasOrigin: z.boolean(),
});
export type GitStatus = z.infer<typeof GitStatus>;

export const GitDiffFile = z.object({
  path: gitPath,
  /** Unified diff as text; '' for a binary, a secret-like or an omitted file. */
  diff: z.string(),
  binary: z.boolean(),
  secret: z.boolean(),
  /** Additive: why `secret` is set. */
  hidden: GitHiddenReason.optional(),
  /** The diff was cut at GIT_DIFF_FILE_MAX, or left out because the answer reached GIT_DIFF_TOTAL_MAX. */
  truncated: z.boolean(),
  omitted: z.boolean(),
});
export type GitDiffFile = z.infer<typeof GitDiffFile>;
export const GitDiff = z.object({ files: z.array(GitDiffFile), truncated: z.boolean() });
export type GitDiff = z.infer<typeof GitDiff>;

export const GitDraft = z.object({
  title: z.string(),
  body: z.string(),
  /** `cerebro`: written by the confined `claude -p`; `automatico`: built from the file list (the brain was unavailable or failed). */
  source: z.enum(['cerebro', 'automatico']),
});
export type GitDraft = z.infer<typeof GitDraft>;

export const GitCommitResult = z.object({
  sha: z.string(),
  branch: z.string().nullable(),
  committed: z.number().int().nonnegative(),
  /** Files left out of the commit, with the reason in PT-BR (a secret-like name). */
  skipped: z.array(z.object({ path: gitPath, reason: z.string() })),
  warnings: z.array(z.string()),
});
export type GitCommitResult = z.infer<typeof GitCommitResult>;

/** What the user must see before a push / PR is sent: the text of the card, and the one-time id that confirms it. */
export const GitCard = z.object({
  cardId: z.string().min(1).max(64),
  action: z.enum(['push', 'pr']),
  branch: z.string(),
  remote: z.string(),
  base: z.string().nullable(),
  commits: z.number().int().nonnegative(),
  direct: z.boolean(),
  text: z.string(),
  expiresAt: z.number().int(),
});
export type GitCard = z.infer<typeof GitCard>;

/** `git_push` / `git_pr` without `cardId` answer `{ card }`; with it, the action ran and the answer is the result. */
export const GitPushResult = z.object({ branch: z.string(), remote: z.string(), commits: z.number().int().nonnegative(), summary: z.string() });
export type GitPushResult = z.infer<typeof GitPushResult>;
export const GitPrResult = z.object({ url: z.string(), draft: z.boolean() });
export type GitPrResult = z.infer<typeof GitPrResult>;

export const GitRequests = {
  git_status: z.object({ type: z.literal('git_status'), reqId: z.string().min(1).max(64), sessionId }),
  /** Without `paths`: the first files of the status (the answer is capped). */
  git_diff: z.object({ type: z.literal('git_diff'), reqId: z.string().min(1).max(64), sessionId, paths: GitPaths.optional() }),
  git_draft_message: z.object({ type: z.literal('git_draft_message'), reqId: z.string().min(1).max(64), sessionId, paths: GitPaths.optional() }),
  /** Local only (no card). Without `paths`: every changed file. */
  git_commit: z.object({ type: z.literal('git_commit'), reqId: z.string().min(1).max(64), sessionId, message: z.string().min(1).max(GIT_COMMIT_MESSAGE_MAX), paths: GitPaths.optional() }),
  /** Click only, in two steps: without `cardId` the daemon answers the card; with the card's id it pushes. Never forced. */
  git_push: z.object({
    type: z.literal('git_push'),
    reqId: z.string().min(1).max(64),
    sessionId,
    cardId: z.string().min(1).max(64).optional(),
    /** The user ticked "enviar direto para <branch>": the only way past the default branch, and never for an isolated session. */
    direto: z.literal(true).optional(),
  }),
  git_pr: z.object({
    type: z.literal('git_pr'),
    reqId: z.string().min(1).max(64),
    sessionId,
    title: z.string().min(1).max(GIT_PR_TITLE_MAX),
    body: z.string().max(GIT_PR_BODY_MAX),
    draft: z.literal(true).optional(),
    cardId: z.string().min(1).max(64).optional(),
  }),
} as const;
