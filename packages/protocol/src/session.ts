import { z } from 'zod';
import { ExternalOrigin } from './external';

export const SessionKind = z.enum(['claude', 'pty']);
export type SessionKind = z.infer<typeof SessionKind>;

/** The error text of a terminal session that could not be resumed after a daemon restart (the UI offers to reopen it). */
export const RESTART_LOST_MESSAGE = 'o terminal fechou quando o Jarbas reiniciou — abrir de novo nesta pasta?';

export const SessionStatus = z.enum(['starting', 'running', 'waiting_user', 'stalled', 'done', 'error', 'stopped']);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const TERMINAL_STATUSES: readonly SessionStatus[] = ['done', 'error', 'stopped'];

export const SessionRole = z.enum(['worker', 'brain']);
export type SessionRole = z.infer<typeof SessionRole>;

// What a client may request. Role is intentionally absent: only the daemon creates the brain.
export const SessionSpec = z.object({
  kind: SessionKind,
  preset: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  projectRoot: z.string().min(1).max(1024),
  title: z.string().min(1).max(200),
  initialPrompt: z.string().max(100_000).optional(),
  /** Additive: start the session in its own git worktree (a new branch under the Jarbas data dir). Only valid for a registered git project. */
  isolate: z.literal(true).optional(),
});
export type SessionSpec = z.infer<typeof SessionSpec>;

/** The isolated branch a session runs in (daemon-built, persisted): the worktree folder and its branch name. */
export const SessionWorktree = z.object({ path: z.string().min(1).max(1024), branch: z.string().min(1).max(200) }).strict();
export type SessionWorktree = z.infer<typeof SessionWorktree>;

export const SessionInfo = SessionSpec.omit({ isolate: true }).extend({
  id: z.string().min(1),
  nodeId: z.string().min(1),
  role: SessionRole,
  status: SessionStatus,
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  /** Plan 3S-2 (additive): the external session this one continues or was handed off from (daemon-built, persisted). */
  externalOrigin: ExternalOrigin.optional(),
  /** Additive: set when the session was spawned with `isolate`; its working folder is `worktree.path`. */
  worktree: SessionWorktree.optional(),
});
export type SessionInfo = z.infer<typeof SessionInfo>;
