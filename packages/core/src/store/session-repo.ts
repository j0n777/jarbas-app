import { ExternalOrigin, SessionInfo, SessionWorktree, TERMINAL_STATUSES, type SessionStatus } from '@jarbas/protocol';
import type { Store } from './store';

interface SessionRow {
  id: string; node_id: string; kind: string; preset: string; project_root: string; title: string;
  role: string; initial_prompt: string | null; status: string; created_at: number; updated_at: number;
  external_origin: string | null; worktree: string | null;
}

const COLUMNS = 'id, node_id, kind, preset, project_root, title, role, initial_prompt, status, created_at, updated_at, external_origin, worktree';

/** The stored origin, or undefined when absent or not a valid ExternalOrigin (a bad row never breaks the listing). */
function originOf(raw: string | null): ExternalOrigin | undefined {
  if (raw === null) return undefined;
  try {
    const r = ExternalOrigin.safeParse(JSON.parse(raw));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

/** The stored worktree, or undefined when absent or not valid (a bad row never breaks the listing). */
function worktreeOf(raw: string | null): SessionWorktree | undefined {
  if (raw === null) return undefined;
  try {
    const r = SessionWorktree.safeParse(JSON.parse(raw));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

function toInfo(r: SessionRow): SessionInfo {
  const externalOrigin = originOf(r.external_origin);
  const worktree = worktreeOf(r.worktree);
  return SessionInfo.parse({
    id: r.id,
    nodeId: r.node_id,
    kind: r.kind,
    preset: r.preset,
    projectRoot: r.project_root,
    title: r.title,
    role: r.role,
    ...(r.initial_prompt !== null ? { initialPrompt: r.initial_prompt } : {}),
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(externalOrigin !== undefined ? { externalOrigin } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
  });
}

export class SessionRepo {
  constructor(private readonly store: Store) {}

  insert(info: SessionInfo): void {
    // only a valid origin is stored (strict schema: no extra keys, the claude.ai link checked)
    const origin = info.externalOrigin !== undefined ? JSON.stringify(ExternalOrigin.parse(info.externalOrigin)) : null;
    this.store.db
      .prepare(`INSERT INTO sessions (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(info.id, info.nodeId, info.kind, info.preset, info.projectRoot, info.title, info.role,
        info.initialPrompt ?? null, info.status, info.createdAt, info.updatedAt, origin,
        info.worktree !== undefined ? JSON.stringify(SessionWorktree.parse(info.worktree)) : null);
  }

  get(id: string): SessionInfo | undefined {
    const row = this.store.db.prepare(`SELECT ${COLUMNS} FROM sessions WHERE id = ?`).get(id) as unknown as SessionRow | undefined;
    return row ? toInfo(row) : undefined;
  }

  list(): SessionInfo[] {
    const rows = this.store.db.prepare(`SELECT ${COLUMNS} FROM sessions ORDER BY created_at, id`).all() as unknown as SessionRow[];
    return rows.map(toInfo);
  }

  updateStatus(id: string, status: SessionStatus, now: number): SessionInfo {
    this.store.db.prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
    const info = this.get(id);
    if (!info) throw new Error(`session ${id} not found`);
    return info;
  }

  rename(id: string, title: string, now: number): SessionInfo {
    this.store.db.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?').run(title, now, id);
    const info = this.get(id);
    if (!info) throw new Error(`session ${id} not found`);
    return info;
  }

  /** True when the row holds a worktree value that is not a valid one (a damaged row, as opposed to NULL = none). */
  hasInvalidWorktree(id: string): boolean {
    const row = this.store.db.prepare('SELECT worktree FROM sessions WHERE id = ?').get(id) as { worktree: string | null } | undefined;
    return row !== undefined && row.worktree !== null && worktreeOf(row.worktree) === undefined;
  }

  /** The worktree was removed: the session no longer has an isolated branch. */
  clearWorktree(id: string, now: number): SessionInfo {
    this.store.db.prepare('UPDATE sessions SET worktree = NULL, updated_at = ? WHERE id = ?').run(now, id);
    const info = this.get(id);
    if (!info) throw new Error(`session ${id} not found`);
    return info;
  }

  setResumeState(id: string, state: string | null): void {
    this.store.db.prepare('UPDATE sessions SET resume_state = ? WHERE id = ?').run(state, id);
  }

  getResumeState(id: string): string | null {
    const row = this.store.db.prepare('SELECT resume_state FROM sessions WHERE id = ?').get(id) as { resume_state: string | null } | undefined;
    return row?.resume_state ?? null;
  }

  /**
   * Plan 3S-2: the non-terminal sessions whose resume state is `state` (an imported session, or a spawned Claude worker
   * whose hook reported that id). A second `--resume` of the same id would append to the same transcript.
   */
  listActiveByResumeState(state: string): SessionInfo[] {
    const terminal = TERMINAL_STATUSES.map(() => '?').join(', ');
    const rows = this.store.db
      .prepare(`SELECT ${COLUMNS} FROM sessions WHERE resume_state = ? AND status NOT IN (${terminal}) ORDER BY created_at, id`)
      .all(state, ...TERMINAL_STATUSES) as unknown as SessionRow[];
    return rows.map(toInfo);
  }

  /** Plan 3S-2: every resume state held by a non-terminal session (for marking external rows already open). */
  activeResumeStates(): Set<string> {
    const terminal = TERMINAL_STATUSES.map(() => '?').join(', ');
    const rows = this.store.db
      .prepare(`SELECT resume_state FROM sessions WHERE resume_state IS NOT NULL AND status NOT IN (${terminal})`)
      .all(...TERMINAL_STATUSES) as { resume_state: string }[];
    return new Set(rows.map((r) => r.resume_state));
  }

  /** Session board: the resume state of every session, ended ones included. */
  resumeStates(): Map<string, string> {
    const rows = this.store.db.prepare('SELECT id, resume_state FROM sessions WHERE resume_state IS NOT NULL').all() as { id: string; resume_state: string }[];
    return new Map(rows.map((r) => [r.id, r.resume_state]));
  }

  /** Item 0: resume state -> id of the non-terminal session that holds it (the newest wins). */
  activeResumeOwners(): Map<string, string> {
    const terminal = TERMINAL_STATUSES.map(() => '?').join(', ');
    const rows = this.store.db
      .prepare(`SELECT id, resume_state FROM sessions WHERE resume_state IS NOT NULL AND status NOT IN (${terminal}) ORDER BY created_at, id`)
      .all(...TERMINAL_STATUSES) as { id: string; resume_state: string }[];
    return new Map(rows.map((r) => [r.resume_state, r.id]));
  }
}
