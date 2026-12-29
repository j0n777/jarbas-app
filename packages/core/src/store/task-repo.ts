import {
  isClosedStatus,
  type SessionStatus,
  TASK_MAX_ACTIVE,
  TASK_MAX_NOTES,
  TASK_NOTE_MAX,
  TASK_STATUS_LABEL,
  type Task,
  TaskCard,
  type TaskCardField,
  type TaskNote,
  type TaskNoteAuthor,
  type TaskStatus,
} from '@jarbas/protocol';
import { readGitBranch } from '../git-head';
import { cleanTaskNote, cleanTaskSummary, cleanTaskTitle, mergeTaskCard, type TaskTextResult } from '../task-rules';
import { foldText, safeCut } from '../text';
import { ftsQuery } from './fts';
import type { Store } from './store';

export type TaskErrorCode =
  | 'invalid_text'
  | 'unknown_task'
  | 'archived'
  | 'too_many_active'
  | 'nothing_to_change'
  | 'unknown_session'
  | 'brain_session'
  | 'not_linked'
  | 'too_many_sessions'
  | 'unregistered_project'
  | 'no_conversation';

/** A refusal with a PT-BR message that never quotes task text (it may reach the brain as a refusal reason). */
export class TaskError extends Error {
  constructor(
    readonly code: TaskErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TaskError';
  }
}

/** Where a task lives: the registered project's canonical root (its key) and its real root (where the branch is read). */
export interface TaskPlace {
  root: string;
  cwd: string;
}

export interface TaskPatch {
  title?: string;
  status?: TaskStatus;
  summary?: string;
  card?: Partial<Record<TaskCardField, string>>;
  note?: string;
}

export type TaskActor = 'user' | 'jarbas';

/** Provenance of a brain write (ASI06): the turn had read untrusted content. */
export interface TaintedWrite {
  taintedWrite?: boolean;
}

export interface TaskRepoOptions {
  now?: () => number;
  /** The branch checked out in a task's folder (default: readGitBranch). */
  branchOf?: (cwd: string | null) => string | null;
  /** The registered project of a session folder: a task without a project adopts it when a session is linked. */
  projectOf?: (sessionRoot: string) => TaskPlace | undefined;
}

interface TaskRow {
  id: number;
  title: string;
  project_root: string | null;
  cwd: string | null;
  branch: string | null;
  status: string;
  summary: string;
  card: string | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  done_at: number | null;
  cancelled_at: number | null;
  archived_at: number | null;
  last_activity_at: number;
  tainted_write: number;
}
interface NoteRow {
  id: number;
  task_id: number;
  ts: number;
  author: string;
  text: string;
}

const COLS =
  'id, title, project_root, cwd, branch, status, summary, card, created_at, updated_at, started_at, done_at, cancelled_at, archived_at, last_activity_at, tainted_write';
const NOTE_COLS = 'id, task_id, ts, author, text';
const BY: Record<TaskActor, string> = { user: 'pelo usuário', jarbas: 'pelo Jarbas' };
/** The final session statuses a linked session can end with. */
export type FinalSessionStatus = Extract<SessionStatus, 'done' | 'error' | 'stopped'>;
const ENDED: Record<FinalSessionStatus, string> = { done: 'concluída', error: 'com erro', stopped: 'parada' };
const SEARCH_TOKENS = 16;
/** Sessions linked to one task at most (the protocol's Task.sessionIds bound). */
export const TASK_MAX_SESSIONS = 200;
/** Closed (and, on request, archived) tasks listed at most, the most recent first; open ones are always all listed. */
export const TASK_LIST_CLOSED = 100;
const OPEN = "archived_at IS NULL AND status NOT IN ('concluida', 'cancelada')";
const CLOSED = "archived_at IS NULL AND status IN ('concluida', 'cancelada')";
const RECENT = 'ORDER BY last_activity_at DESC, id DESC';
/** Session ids appear in notes only as a short prefix (never their titles: those are free text). */
const short = (sessionId: string) => sessionId.slice(0, 8);

function parseCard(raw: string | null): TaskCard | null {
  if (raw === null) return null;
  try {
    const r = TaskCard.safeParse(JSON.parse(raw));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

const toNote = (r: NoteRow): TaskNote => ({ id: r.id, taskId: r.task_id, ts: r.ts, author: r.author as TaskNoteAuthor, text: r.text });

function must(r: TaskTextResult): string {
  if (!r.ok) throw new TaskError('invalid_text', r.reason);
  return r.text;
}

/** Status dates (spec §3.1): started_at once; done_at / cancelled_at for the status entered, cleared otherwise. */
export function transitionDates(
  t: { startedAt: number | null },
  to: TaskStatus,
  now: number,
): { startedAt: number | null; doneAt: number | null; cancelledAt: number | null } {
  return {
    startedAt: to === 'em_andamento' && t.startedAt === null ? now : t.startedAt,
    doneAt: to === 'concluida' ? now : null,
    cancelledAt: to === 'cancelada' ? now : null,
  };
}

/**
 * Tasks (spec 3M §3): fixed statuses with dates stamped by transition, a resumption card, dated notes (≤ 200, the
 * oldest system notes go first), the sessions linked to each task (a session belongs to at most one) and the branch
 * read lexically from the task's folder. At most 50 active tasks (not concluded, cancelled or archived).
 */
export class TaskRepo {
  private readonly now: () => number;
  private readonly branchOf: (cwd: string | null) => string | null;
  private readonly projectOf: (sessionRoot: string) => TaskPlace | undefined;

  constructor(
    private readonly store: Store,
    opts: TaskRepoOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.branchOf = opts.branchOf ?? readGitBranch;
    this.projectOf = opts.projectOf ?? (() => undefined);
  }

  private get db() {
    return this.store.db;
  }

  get(id: number): Task | undefined {
    const r = this.db.prepare(`SELECT ${COLS} FROM tasks WHERE id = ?`).get(id) as unknown as TaskRow | undefined;
    return r ? this.toTask(r, this.sessionsOf(id)) : undefined;
  }

  /**
   * Most recent activity first, bounded: every open task (at most TASK_MAX_ACTIVE), the TASK_LIST_CLOSED most recent
   * closed ones and, only with includeArchived, the TASK_LIST_CLOSED most recently active archived ones.
   */
  list(opts: { includeArchived?: boolean } = {}): Task[] {
    const parts = [
      `SELECT ${COLS} FROM tasks WHERE ${OPEN}`,
      `SELECT * FROM (SELECT ${COLS} FROM tasks WHERE ${CLOSED} ${RECENT} LIMIT ${TASK_LIST_CLOSED})`,
    ];
    if (opts.includeArchived) parts.push(`SELECT * FROM (SELECT ${COLS} FROM tasks WHERE archived_at IS NOT NULL ${RECENT} LIMIT ${TASK_LIST_CLOSED})`);
    return this.withLinks(this.db.prepare(`${parts.join(' UNION ALL ')} ${RECENT}`).all() as unknown as TaskRow[]);
  }

  /** Every task (open, closed and archived, unbounded), most recent activity first: only the Obsidian export reads it. */
  listAllForExport(): Task[] {
    return this.withLinks(this.db.prepare(`SELECT ${COLS} FROM tasks ${RECENT}`).all() as unknown as TaskRow[], true);
  }

  /** Rows to tasks with their linked sessions; `everyTask` reads all links at once (no bound on the IN list). */
  private withLinks(rows: TaskRow[], everyTask = false): Task[] {
    if (rows.length === 0) return [];
    const links = new Map<number, string[]>();
    const all = (
      everyTask
        ? this.db.prepare('SELECT task_id, session_id FROM task_sessions ORDER BY linked_at, session_id').all()
        : this.db
            .prepare(`SELECT task_id, session_id FROM task_sessions WHERE task_id IN (${rows.map(() => '?').join(', ')}) ORDER BY linked_at, session_id`)
            .all(...rows.map((r) => r.id))
    ) as unknown as { task_id: number; session_id: string }[];
    for (const l of all) {
      const ids = links.get(l.task_id);
      if (ids) ids.push(l.session_id);
      else links.set(l.task_id, [l.session_id]);
    }
    return rows.map((r) => this.toTask(r, links.get(r.id) ?? []));
  }

  activeCount(): number {
    const r = this.db.prepare(`SELECT count(*) AS n FROM tasks WHERE ${OPEN}`).get() as unknown as { n: number };
    return Number(r.n);
  }

  /** The opening pack's tasks (spec §1.3): not archived, not closed, most recent activity first. */
  openForPack(limit: number): Task[] {
    return this.list()
      .filter((t) => !isClosedStatus(t.status))
      .slice(0, Math.max(0, limit));
  }

  taskOfSession(sessionId: string): number | undefined {
    const r = this.db.prepare('SELECT task_id AS t FROM task_sessions WHERE session_id = ?').get(sessionId) as unknown as { t: number } | undefined;
    return r?.t;
  }

  /**
   * `opts.taintedWrite`: the brain writes during a turn that read untrusted content (Task.taintedWrite; never cleared).
   * `notes` (Plan 3S-2): the first notes by the same author, in order, written in the same transaction as the task (a
   * refused note or an I/O failure leaves no task and no partial notes).
   */
  create(input: { title: string; place?: TaskPlace | null; objetivo?: string; notes?: readonly string[] }, by: TaskActor, opts: TaintedWrite = {}): Task {
    return this.store.transaction(() => {
      const title = must(cleanTaskTitle(input.title));
      const notes = (input.notes ?? []).map((n) => must(cleanTaskNote(n)));
      let card: TaskCard | null = null;
      if (input.objetivo !== undefined && input.objetivo.trim() !== '') {
        const m = mergeTaskCard(null, { objetivo: input.objetivo });
        if (!m.ok) throw new TaskError('invalid_text', m.reason);
        card = m.card;
      }
      this.requireRoom();
      const now = this.now();
      const place = input.place ?? null;
      const r = this.db
        .prepare(
          'INSERT INTO tasks (title, project_root, cwd, branch, status, summary, card, created_at, updated_at, last_activity_at, tainted_write) ' +
            "VALUES (?, ?, ?, ?, 'a_fazer', '', ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(title, place?.root ?? null, place?.cwd ?? null, this.branchOf(place?.cwd ?? null), card ? JSON.stringify(card) : null, now, now, now, opts.taintedWrite ? 1 : 0) as unknown as {
        id: number;
      };
      this.insertNote(r.id, 'sistema', `tarefa criada ${BY[by]}`);
      for (const note of notes) this.insertNote(r.id, by, note);
      return this.get(r.id)!;
    });
  }

  /** Validates everything before writing (a refusal leaves the task untouched). Archiving is setArchived's job. */
  update(id: number, patch: TaskPatch, by: TaskActor, opts: TaintedWrite = {}): Task {
    return this.store.transaction(() => {
      const t = this.require(id);
      if (t.archivedAt !== null) throw new TaskError('archived', `a tarefa T${id} está arquivada`);
      // A status equal to the current one is no change (it would only bump the activity).
      const sameStatus = patch.status === undefined || patch.status === t.status;
      if (patch.title === undefined && sameStatus && patch.summary === undefined && patch.card === undefined && patch.note === undefined) {
        throw new TaskError('nothing_to_change', 'nada para mudar');
      }
      const sets: string[] = [];
      const values: (string | number | null)[] = [];
      if (patch.title !== undefined) {
        sets.push('title = ?');
        values.push(must(cleanTaskTitle(patch.title)));
      }
      if (patch.summary !== undefined) {
        sets.push('summary = ?');
        values.push(must(cleanTaskSummary(patch.summary)));
      }
      if (patch.card !== undefined) {
        const m = mergeTaskCard(t.card, patch.card);
        if (!m.ok) throw new TaskError('invalid_text', m.reason);
        sets.push('card = ?');
        values.push(JSON.stringify(m.card));
      }
      const note = patch.note !== undefined ? must(cleanTaskNote(patch.note)) : undefined;
      const now = this.now();
      const to = patch.status !== undefined && patch.status !== t.status ? patch.status : undefined;
      if (to !== undefined) {
        if (isClosedStatus(t.status) && !isClosedStatus(to)) this.requireRoom();
        const d = transitionDates(t, to, now);
        sets.push('status = ?', 'started_at = ?', 'done_at = ?', 'cancelled_at = ?', 'branch = ?');
        values.push(to, d.startedAt, d.doneAt, d.cancelledAt, this.branchOf(t.cwd));
      }
      sets.push('updated_at = ?', 'last_activity_at = ?');
      values.push(now, now);
      if (opts.taintedWrite) sets.push('tainted_write = 1');
      this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
      if (to !== undefined) this.insertNote(id, 'sistema', `status: ${TASK_STATUS_LABEL[t.status]} → ${TASK_STATUS_LABEL[to]} (${BY[by]})`);
      if (note !== undefined) this.insertNote(id, by, note);
      return this.get(id)!;
    });
  }

  /**
   * The user archives or restores (reversible); restoring an active task counts against the limit. Archiving clears any
   * conversation focus on the task (restoring does not bring it back).
   */
  setArchived(id: number, archived: boolean, how: 'user' | 'auto' = 'user'): Task {
    return this.store.transaction(() => {
      const t = this.require(id);
      if (archived === (t.archivedAt !== null)) return t;
      if (!archived && !isClosedStatus(t.status)) this.requireRoom();
      const now = this.now();
      // unarchiving is activity: a task the user brought back must not look stale (and be archived again) at once
      this.db.prepare('UPDATE tasks SET archived_at = ?, updated_at = ?, last_activity_at = CASE WHEN ? THEN last_activity_at ELSE ? END WHERE id = ?').run(archived ? now : null, now, archived ? 1 : 0, now, id);
      // an archived task is out of the brain's reach: no conversation keeps recording its messages with it
      if (archived) this.db.prepare('UPDATE conversations SET focus_task_id = NULL WHERE focus_task_id = ?').run(id);
      this.insertNote(id, 'sistema', archived ? (how === 'auto' ? 'tarefa arquivada sozinha (parada há muito tempo)' : 'tarefa arquivada pelo usuário') : 'tarefa desarquivada pelo usuário');
      return this.get(id)!;
    });
  }

  /** Real deletion (spec §3.3): the task, its notes and links; the sessions stay. The focus and message pointers go too. */
  delete(id: number): { notes: number; sessions: number } {
    const out = this.store.transaction(() => {
      this.require(id);
      const notes = Number(this.db.prepare('DELETE FROM task_notes WHERE task_id = ?').run(id).changes);
      const sessions = Number(this.db.prepare('DELETE FROM task_sessions WHERE task_id = ?').run(id).changes);
      this.db.prepare('UPDATE conversations SET focus_task_id = NULL WHERE focus_task_id = ?').run(id);
      this.db.prepare('UPDATE messages SET task_id = NULL WHERE task_id = ?').run(String(id));
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
      return { notes, sessions };
    });
    this.compact();
    return out;
  }

  /** Links a session (moving it from its previous task, if any). A task without a project adopts the session's. */
  link(taskId: number, sessionId: string, by: TaskActor, opts: TaintedWrite = {}): Task {
    return this.store.transaction(() => {
      const t = this.require(taskId);
      if (t.archivedAt !== null) throw new TaskError('archived', `a tarefa T${taskId} está arquivada`);
      const s = this.db.prepare('SELECT role, project_root FROM sessions WHERE id = ?').get(sessionId) as unknown as
        | { role: string; project_root: string }
        | undefined;
      if (!s) throw new TaskError('unknown_session', 'sessão não encontrada');
      if (s.role === 'brain') throw new TaskError('brain_session', 'a sessão do próprio Jarbas não entra em tarefas');
      const prev = this.taskOfSession(sessionId);
      if (prev === taskId) return t;
      if (t.sessionIds.length >= TASK_MAX_SESSIONS) {
        throw new TaskError('too_many_sessions', `a tarefa T${taskId} já tem ${TASK_MAX_SESSIONS} sessões ligadas — desligue uma antes`);
      }
      const now = this.now();
      this.db
        .prepare(
          'INSERT INTO task_sessions (session_id, task_id, linked_at, end_noted) VALUES (?, ?, ?, 0) ' +
            'ON CONFLICT(session_id) DO UPDATE SET task_id = excluded.task_id, linked_at = excluded.linked_at, end_noted = 0',
        )
        .run(sessionId, taskId, now);
      if (prev !== undefined) {
        this.insertNote(prev, 'sistema', `sessão ${short(sessionId)} movida para a tarefa T${taskId}`);
        this.db.prepare('UPDATE tasks SET last_activity_at = ?, updated_at = ? WHERE id = ?').run(now, now, prev);
      }
      this.insertNote(taskId, 'sistema', `sessão ${short(sessionId)} ligada (${BY[by]})`);
      const place = t.projectRoot === null ? this.projectOf(s.project_root) : undefined;
      if (place) this.db.prepare('UPDATE tasks SET project_root = ?, cwd = ? WHERE id = ?').run(place.root, place.cwd, taskId);
      const cwd = place?.cwd ?? t.cwd;
      this.db
        .prepare(`UPDATE tasks SET branch = ?, updated_at = ?, last_activity_at = ?${opts.taintedWrite ? ', tainted_write = 1' : ''} WHERE id = ?`)
        .run(this.branchOf(cwd), now, now, taskId);
      return this.get(taskId)!;
    });
  }

  /** Unlinks a session from `taskId` only (the task the user saw it in). */
  unlink(taskId: number, sessionId: string, by: TaskActor): Task {
    return this.store.transaction(() => {
      this.require(taskId);
      if (this.taskOfSession(sessionId) !== taskId) throw new TaskError('not_linked', `a sessão não está ligada à tarefa T${taskId}`);
      const now = this.now();
      this.db.prepare('DELETE FROM task_sessions WHERE session_id = ?').run(sessionId);
      this.insertNote(taskId, 'sistema', `sessão ${short(sessionId)} desligada (${BY[by]})`);
      this.db.prepare('UPDATE tasks SET updated_at = ?, last_activity_at = ? WHERE id = ?').run(now, now, taskId);
      return this.get(taskId)!;
    });
  }

  /** A linked session reached a final status: one system note per link (persisted: a restart never repeats it). */
  noteSessionEnded(sessionId: string, status: FinalSessionStatus): Task | undefined {
    return this.store.transaction(() => {
      const r = this.db.prepare('SELECT task_id, end_noted FROM task_sessions WHERE session_id = ?').get(sessionId) as unknown as
        | { task_id: number; end_noted: number }
        | undefined;
      if (!r || r.end_noted !== 0) return undefined;
      const now = this.now();
      this.db.prepare('UPDATE task_sessions SET end_noted = 1 WHERE session_id = ?').run(sessionId);
      this.insertNote(r.task_id, 'sistema', `sessão ${short(sessionId)} terminou (${ENDED[status]})`);
      this.db.prepare('UPDATE tasks SET updated_at = ?, last_activity_at = ? WHERE id = ?').run(now, now, r.task_id);
      return this.get(r.task_id);
    });
  }

  /**
   * Activity of a linked session (a status change) moves its task's last activity (the 7-day stale rule). Returns the
   * task touched, if any.
   */
  touchSession(sessionId: string): number | undefined {
    const r = this.db
      .prepare('UPDATE tasks SET last_activity_at = ? WHERE id = (SELECT task_id FROM task_sessions WHERE session_id = ?) RETURNING id')
      .get(this.now(), sessionId) as unknown as { id: number } | undefined;
    return r?.id;
  }

  /** The newest `limit` notes of a task, oldest first. */
  notes(taskId: number, limit: number): TaskNote[] {
    const rows = this.db
      .prepare(`SELECT ${NOTE_COLS} FROM task_notes WHERE task_id = ? ORDER BY id DESC LIMIT ?`)
      .all(taskId, Math.max(1, Math.floor(limit))) as unknown as NoteRow[];
    return rows.reverse().map(toNote);
  }

  /** Task ids whose notes match (literal FTS, accent-insensitive) or whose title/summary contain every word (folded). */
  search(query: string): number[] {
    const ids = new Set<number>();
    const match = ftsQuery(query);
    if (match !== undefined) {
      const rows = this.db
        .prepare('SELECT DISTINCT n.task_id AS t FROM task_notes_fts JOIN task_notes n ON n.id = task_notes_fts.rowid WHERE task_notes_fts MATCH ? LIMIT 500')
        .all(match) as unknown as { t: number }[];
      for (const r of rows) ids.add(r.t);
    }
    const words = foldText(query)
      .split(/\s+/)
      .filter((w) => w.length > 0)
      .slice(0, SEARCH_TOKENS);
    if (words.length > 0) {
      // Every task, archived and old closed ones too (list() is bounded); only the columns searched.
      const rows = this.db.prepare('SELECT id, title, summary FROM tasks').all() as unknown as { id: number; title: string; summary: string }[];
      for (const t of rows) {
        const hay = foldText(`${t.title} ${t.summary}`);
        if (words.every((w) => hay.includes(w))) ids.add(t.id);
      }
    }
    return [...ids].sort((a, b) => a - b);
  }

  private require(id: number): Task {
    const t = this.get(id);
    if (!t) throw new TaskError('unknown_task', `a tarefa T${id} não existe`);
    return t;
  }

  private requireRoom(): void {
    if (this.activeCount() >= TASK_MAX_ACTIVE) {
      throw new TaskError('too_many_active', `limite de ${TASK_MAX_ACTIVE} tarefas ativas atingido — conclua, cancele ou arquive uma antes`);
    }
  }

  private sessionsOf(id: number): string[] {
    const rows = this.db.prepare('SELECT session_id FROM task_sessions WHERE task_id = ? ORDER BY linked_at, session_id').all(id) as unknown as {
      session_id: string;
    }[];
    return rows.map((r) => r.session_id);
  }

  private toTask(r: TaskRow, sessionIds: string[]): Task {
    return {
      id: r.id,
      title: r.title,
      projectRoot: r.project_root,
      cwd: r.cwd,
      branch: r.branch,
      status: r.status as TaskStatus,
      summary: r.summary,
      card: parseCard(r.card),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      startedAt: r.started_at,
      doneAt: r.done_at,
      cancelledAt: r.cancelled_at,
      archivedAt: r.archived_at,
      lastActivityAt: r.last_activity_at,
      sessionIds,
      ...(r.tainted_write !== 0 ? { taintedWrite: true as const } : {}),
    };
  }

  /**
   * Inserts a note, then keeps at most TASK_MAX_NOTES: the oldest other system notes go first, then the oldest of any
   * author. The note just inserted is never a candidate (a new system note cannot evict itself).
   */
  private insertNote(taskId: number, author: TaskNoteAuthor, text: string): void {
    const { id } = this.db
      .prepare('INSERT INTO task_notes (task_id, ts, author, text) VALUES (?, ?, ?, ?) RETURNING id')
      .get(taskId, this.now(), author, safeCut(text, TASK_NOTE_MAX)) as unknown as { id: number };
    const n = Number((this.db.prepare('SELECT count(*) AS n FROM task_notes WHERE task_id = ?').get(taskId) as unknown as { n: number }).n);
    if (n <= TASK_MAX_NOTES) return;
    this.db
      .prepare(
        'DELETE FROM task_notes WHERE id IN (SELECT id FROM task_notes WHERE task_id = ? AND id <> ? ' +
          "ORDER BY CASE author WHEN 'sistema' THEN 0 ELSE 1 END, id LIMIT ?)",
      )
      .run(taskId, id, n - TASK_MAX_NOTES);
  }

  /** After a deletion: merge the index segments and fold the WAL back (best effort; secure_delete is on). */
  private compact(): void {
    try {
      this.db.exec("INSERT INTO task_notes_fts(task_notes_fts) VALUES ('optimize')");
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // another reader may hold the WAL; the pages are already overwritten
    }
  }
}
