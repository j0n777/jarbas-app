import type { BrainTask, BrainTaskPort, PortResult } from '@jarbas/brain';
import {
  type AuditActor,
  type ConversationRepo,
  type FinalSessionStatus,
  type ProjectsRepo,
  type TaintedWrite,
  type TaskActor,
  TaskError,
  type TaskPatch,
  type TaskPlace,
  type TaskRepo,
} from '@jarbas/core';
import {
  type DeleteTaskResult,
  PACK_TASKS,
  type ServerMessage,
  type SessionInfo,
  TASK_AUTO_ARCHIVE_MS,
  TASK_NOTES_SHOWN,
  type Task,
  type TaskDetail,
  TERMINAL_STATUSES,
} from '@jarbas/protocol';

/** What the task layer needs from the session manager (SessionManager satisfies it). */
export interface TaskSessionPort {
  get(id: string): SessionInfo | undefined;
  hasOpenAsks(id: string): boolean;
  /** The newest sign of life of a session (an event or a status change); absent when the port cannot tell. */
  lastActivityAt?(id: string): number | undefined;
  onSessionUpdate(listener: (s: SessionInfo) => void): () => void;
}

export interface TaskServiceOptions {
  tasks: TaskRepo;
  projects: ProjectsRepo;
  conversations: ConversationRepo;
  sessions: TaskSessionPort;
  /** Sessions with a pending brain confirmation request (a "pedido aberto"). */
  requestSessions(): ReadonlySet<string>;
  /** task_update is control-only (isControlOnlyPush). */
  broadcast(msg: ServerMessage): void;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  log(msg: string, extra?: Record<string, unknown>): void;
  now?: () => number;
  /**
   * A task went to `concluida` (by the user or the brain), once per transition: reopening it and finishing it again is
   * another transition. Front 3's reflection listens here; absent: no effect. Never throws into the update.
   */
  onTaskDone?(taskId: number): void;
}

/** listar_tarefas returns at most this many (most recent activity first). */
const BRAIN_LIST_MAX = 50;
/** An activity bump (session update, focused message) pushes its task at most once in this window. */
export const ACTIVITY_PUSH_MS = 5_000;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const auditActor = (by: TaskActor): AuditActor => (by === 'user' ? 'user' : 'brain');
/** The audit records only that a brain write was tainted (a flag), never what it wrote. */
const taintedDetail = (opts: TaintedWrite): { taintedWrite?: true } => (opts.taintedWrite ? { taintedWrite: true } : {});

/**
 * Tasks on the daemon side (spec 3M §3): the user's and the brain's actions, the system notes a session's end leaves,
 * "aguardando você" derived from the linked sessions, the brain's port and the control-only `task_update` pushes. The
 * audit records ids, counts, field names and codes only (never a title, summary, card or note).
 */
export class TaskService {
  readonly #o: TaskServiceOptions;
  #off: (() => void) | undefined;
  readonly #now: () => number;
  /** When each task was last pushed (any task_update upsert): the activity throttle. */
  readonly #pushedAt = new Map<number, number>();

  constructor(o: TaskServiceOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }

  /** Session updates: a final status leaves one system note (and a push); any other update moves the activity. */
  start(): void {
    this.#off ??= this.#o.sessions.onSessionUpdate((s) => {
      try {
        if (TERMINAL_STATUSES.includes(s.status)) {
          const t = this.#o.tasks.noteSessionEnded(s.id, s.status as FinalSessionStatus);
          if (t) this.#upsert(t);
        } else {
          const id = this.#o.tasks.touchSession(s.id);
          if (id !== undefined) this.activity(id);
        }
      } catch (err) {
        this.#o.log('task session update failed', { error: errText(err) });
      }
    });
  }

  stop(): void {
    this.#off?.();
    this.#off = undefined;
  }

  /**
   * A task's last activity moved (a linked session's update, a message with the task in focus): pushed so the island
   * never shows an active task as stale, at most once per task every ACTIVITY_PUSH_MS (any push counts).
   */
  activity(taskId: number): void {
    const last = this.#pushedAt.get(taskId);
    if (last !== undefined && this.#now() - last < ACTIVITY_PUSH_MS) return;
    const t = this.#o.tasks.get(taskId);
    if (t) this.#upsert(t);
  }

  list(includeArchived = false): Task[] {
    return this.#o.tasks.list({ includeArchived });
  }

  get(id: number): TaskDetail {
    const task = this.#o.tasks.get(id);
    if (!task) throw new TaskError('unknown_task', `a tarefa T${id} não existe`);
    return { task, notes: this.#o.tasks.notes(id, TASK_NOTES_SHOWN) };
  }

  /**
   * `opts.taintedWrite`: a brain write from a turn that read untrusted content (audited as a flag, never the text).
   * `notes` (Plan 3S-2): the first notes, in order, by the same author (the hand-off summary split by the desktop).
   */
  create(by: TaskActor, input: { title: string; projectRoot?: string; objetivo?: string; notes?: readonly string[] }, opts: TaintedWrite = {}): Task {
    const place = input.projectRoot !== undefined ? this.#place(input.projectRoot) : null;
    const notes = input.notes ?? [];
    // the task and its notes in one store transaction: a refused note or an I/O failure leaves nothing behind
    const t = this.#o.tasks.create(
      { title: input.title, place, ...(input.objetivo !== undefined ? { objetivo: input.objetivo } : {}), ...(notes.length > 0 ? { notes } : {}) },
      by,
      opts,
    );
    this.#o.audit(auditActor(by), 'task_created', { taskId: t.id, project: place !== null, notes: notes.length, ...taintedDetail(opts) });
    this.#upsert(t);
    return t;
  }

  update(by: TaskActor, id: number, patch: TaskPatch, opts: TaintedWrite = {}): Task {
    const wasDone = this.#o.tasks.get(id)?.status === 'concluida';
    const t = this.#o.tasks.update(id, patch, by, opts);
    const fields = Object.entries(patch)
      .filter(([, v]) => v !== undefined)
      .map(([k]) => k)
      .sort();
    this.#o.audit(auditActor(by), 'task_updated', {
      taskId: id,
      fields,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...taintedDetail(opts),
    });
    this.#upsert(t);
    if (!wasDone && t.status === 'concluida') {
      try {
        this.#o.onTaskDone?.(id);
      } catch (err) {
        this.#o.log('task done handler failed', { error: errText(err) });
      }
    }
    return t;
  }

  /**
   * `auto`: the app archives a task that stopped on its own (no question, "Desfazer" is the way back). Only an `em_andamento`
   * task without activity for TASK_AUTO_ARCHIVE_MS, checked here again: the client cannot archive anything else this way.
   */
  archive(id: number, archived: boolean, auto = false): Task {
    if (auto) {
      const cur = this.#o.tasks.get(id);
      if (!archived || !cur || cur.archivedAt !== null || cur.status !== 'em_andamento' || this.#now() - cur.lastActivityAt < TASK_AUTO_ARCHIVE_MS) {
        throw new TaskError('invalid_text', 'a tarefa não está parada há tempo suficiente');
      }
      // a linked session that worked in the last 14 days keeps the task alive even when the task's own record did not change
      const since = this.#now() - TASK_AUTO_ARCHIVE_MS;
      if (cur.sessionIds.some((sid) => (this.#o.sessions.lastActivityAt?.(sid) ?? 0) > since)) {
        throw new TaskError('invalid_text', 'a tarefa não está parada há tempo suficiente');
      }
    }
    const t = this.#o.tasks.setArchived(id, archived, auto ? 'auto' : 'user');
    this.#o.audit(auto ? 'system' : 'user', 'task_archived', { taskId: id, archived, ...(auto ? { auto: true } : {}) });
    this.#upsert(t);
    return t;
  }

  delete(id: number): DeleteTaskResult {
    const r = this.#o.tasks.delete(id);
    this.#o.audit('user', 'task_deleted', { taskId: id, notes: r.notes, sessions: r.sessions });
    this.#pushedAt.delete(id);
    this.#o.broadcast({ type: 'task_update', change: { kind: 'deleted', id } });
    return r;
  }

  link(by: TaskActor, taskId: number, sessionId: string, opts: TaintedWrite = {}): Task {
    const prev = this.#o.tasks.taskOfSession(sessionId);
    const t = this.#o.tasks.link(taskId, sessionId, by, opts);
    this.#o.audit(auditActor(by), 'task_session_linked', { taskId, sessionId, ...taintedDetail(opts) });
    this.#upsert(t);
    if (prev !== undefined && prev !== taskId) {
      const p = this.#o.tasks.get(prev);
      if (p) this.#upsert(p);
    }
    return t;
  }

  unlink(taskId: number, sessionId: string): Task {
    const t = this.#o.tasks.unlink(taskId, sessionId, 'user');
    this.#o.audit('user', 'task_session_unlinked', { taskId, sessionId });
    this.#upsert(t);
    return t;
  }

  /**
   * "Aguardando você": a linked session waits for the user (its status or an open ask) or has a pending brain
   * request (spec §3.1). Derived, never stored.
   */
  waiting(task: Task): boolean {
    const requests = this.#o.requestSessions();
    return task.sessionIds.some(
      (id) => requests.has(id) || this.#o.sessions.get(id)?.status === 'waiting_user' || this.#o.sessions.hasOpenAsks(id),
    );
  }

  /** The task exists and is not archived (the policy's check before linking or spawning into it). */
  taskOpen(id: number): boolean {
    const t = this.#o.tasks.get(id);
    return t !== undefined && t.archivedAt === null;
  }

  /** The opening pack's `<tarefas_abertas>` (spec §1.3). */
  openForPack(): BrainTask[] {
    return this.#o.tasks.openForPack(PACK_TASKS).map((t) => this.#view(t));
  }

  /**
   * What the brain's task tools act on. Refusals come back with their code (the brain shows the code's fixed PT-BR
   * reason); the MCP route audits them once (brain_refused) and counts them toward the brain's refusal budget.
   */
  port(): BrainTaskPort {
    const guard = <T extends object>(fn: () => T): PortResult<T> => {
      try {
        return { ok: true as const, ...fn() };
      } catch (err) {
        if (!(err instanceof TaskError)) throw err;
        return { ok: false, reason: err.message, code: err.code };
      }
    };
    return {
      create: (i, prov) =>
        guard(() => ({
          id: this.create(
            'jarbas',
            {
              title: i.titulo,
              ...(i.projectRoot !== undefined ? { projectRoot: i.projectRoot } : {}),
              ...(i.objetivo !== undefined ? { objetivo: i.objetivo } : {}),
            },
            { taintedWrite: prov.tainted },
          ).id,
        })),
      update: (id, p, prov) =>
        guard(() => {
          this.update(
            'jarbas',
            id,
            {
              ...(p.status !== undefined ? { status: p.status } : {}),
              ...(p.resumo !== undefined ? { summary: p.resumo } : {}),
              ...(p.cartao !== undefined ? { card: p.cartao } : {}),
              ...(p.nota !== undefined ? { note: p.nota } : {}),
            },
            { taintedWrite: prov.tainted },
          );
          return {};
        }),
      link: (taskId, sessionId, prov) =>
        guard(() => {
          this.link('jarbas', taskId, sessionId, { taintedWrite: prov.tainted });
          return {};
        }),
      list: (f) => {
        const ids = f.consulta !== undefined ? new Set(this.#o.tasks.search(f.consulta)) : undefined;
        return this.list(false)
          .filter(
            (t) =>
              (f.status === undefined || t.status === f.status) &&
              (f.projectRoot === undefined || t.projectRoot === f.projectRoot) &&
              (ids === undefined || ids.has(t.id)),
          )
          .slice(0, BRAIN_LIST_MAX)
          .map((t) => this.#view(t));
      },
      get: (id) => {
        const task = this.#o.tasks.get(id);
        if (!task) return undefined;
        this.#o.audit('brain', 'brain_read_task', { taskId: id });
        const sessions = task.sessionIds.flatMap((sid) => {
          const s = this.#o.sessions.get(sid);
          return s ? [{ id: s.id, title: s.title, preset: s.preset, status: s.status }] : [];
        });
        return { ...this.#view(task), notes: this.#o.tasks.notes(id, TASK_NOTES_SHOWN), sessions };
      },
      focus: (id) =>
        guard(() => {
          const conv = this.#o.conversations.current();
          if (!conv) throw new TaskError('no_conversation', 'nenhuma conversa aberta');
          if (id !== null && !this.taskOpen(id)) throw new TaskError('unknown_task', `a tarefa T${id} não existe ou está arquivada`);
          this.#o.conversations.setFocus(conv.id, id);
          this.#o.audit('brain', 'task_focused', { taskId: id });
          return {};
        }),
    };
  }

  /** A registered project's name by its canonical root (null: no project, or no longer registered). */
  projectName(root: string | null): string | null {
    return root === null ? null : (this.#o.projects.findByCanonical(root)?.name ?? null);
  }

  /** A registered project by its canonical root → where the task lives (its real root is where the branch is read). */
  #place(root: string): TaskPlace {
    const p = this.#o.projects.findByCanonical(root);
    if (!p) throw new TaskError('unregistered_project', 'projeto não registrado — registre o projeto no Jarbas');
    return { root: p.root, cwd: p.realRoot };
  }

  #view(task: Task): BrainTask {
    return { task, waiting: this.waiting(task), projectName: this.projectName(task.projectRoot) };
  }

  #upsert(task: Task): void {
    this.#pushedAt.set(task.id, this.#now());
    this.#o.broadcast({ type: 'task_update', change: { kind: 'upsert', task } });
  }
}
