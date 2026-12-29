import type { ReflectionKind, ReflectionRecord, ReflectionStatus } from '@jarbas/protocol';
import type { Store } from './store';

/** Statuses that count as "a call was made": the daily limits and the spacing only look at these. */
const CALL_STATUSES = "('pendente', 'ok', 'invalida', 'falhou')";

export interface ReflectionPlan {
  titulo: string;
  passos: string[];
  /** The task the user made from this plan (once). */
  taskId?: number;
}

/** A stored reflection: the wire record plus what only the daemon needs (never sent as is). */
export interface ReflectionRow extends ReflectionRecord {
  sourceKey: string;
  plan: ReflectionPlan | null;
  onlyUserInput: boolean;
  durationMs: number | null;
}

export interface ReflectionFinish {
  code?: string | null;
  title?: string | null;
  summary?: string | null;
  notePath?: string | null;
  plan?: ReflectionPlan | null;
  madeMemories?: number;
  madePlan?: boolean;
  madeSkill?: boolean;
  outChars?: number;
  durationMs?: number | null;
}

interface Row {
  id: number;
  source_key: string;
  kind: string;
  status: string;
  code: string | null;
  title: string | null;
  summary: string | null;
  note_path: string | null;
  plan: string | null;
  made_memories: number;
  made_plan: number;
  made_skill: number;
  only_user_input: number;
  in_chars: number;
  out_chars: number;
  duration_ms: number | null;
  created_at: number;
  finished_at: number | null;
}

const toRow = (r: Row): ReflectionRow => ({
  id: r.id,
  sourceKey: r.source_key,
  kind: r.kind as ReflectionKind,
  status: r.status as ReflectionStatus,
  code: r.code,
  title: r.title,
  summary: r.summary,
  notePath: r.note_path,
  plan: r.plan ? (JSON.parse(r.plan) as ReflectionPlan) : null,
  madeMemories: r.made_memories,
  madePlan: r.made_plan !== 0,
  madeSkill: r.made_skill !== 0,
  onlyUserInput: r.only_user_input !== 0,
  inChars: r.in_chars,
  outChars: r.out_chars,
  durationMs: r.duration_ms,
  createdAt: r.created_at,
  finishedAt: r.finished_at,
});

/** What goes to the interface: exactly the protocol's ReflectionRecord (no source key, no plan JSON). */
export function reflectionWire(r: ReflectionRow): ReflectionRecord {
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    code: r.code,
    title: r.title,
    summary: r.summary,
    notePath: r.notePath,
    madeMemories: r.madeMemories,
    madePlan: r.madePlan,
    madeSkill: r.madeSkill,
    inChars: r.inChars,
    outChars: r.outChars,
    createdAt: r.createdAt,
    finishedAt: r.finishedAt,
  };
}

/** The local calendar day (`AAAA-MM-DD`) of a timestamp: "today" for the daily limits is the user's own day. */
export function localDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const COLS =
  'id, source_key, kind, status, code, title, summary, note_path, plan, made_memories, made_plan, made_skill, only_user_input, in_chars, out_chars, duration_ms, created_at, finished_at';

/**
 * The reflections (Front 3, D5): one row per `source_key` (the same event never reflects twice), the counters behind the
 * daily limits and the spacing between calls. Texts here are the model's own (title, summary): they are shown as plain
 * text by the interface, and the audit never gets them.
 */
export class ReflectionRepo {
  readonly #now: () => number;

  constructor(
    private readonly store: Store,
    opts: { now?: () => number } = {},
  ) {
    this.#now = opts.now ?? Date.now;
  }

  /**
   * Opens a record as `pendente`. A second attempt with the same `source_key` creates nothing and returns the existing
   * record (`created: false`).
   */
  begin(sourceKey: string, kind: ReflectionKind, inChars: number, onlyUserInput = false): { record: ReflectionRow; created: boolean } {
    return this.store.transaction(() => {
      const existing = this.byKey(sourceKey);
      if (existing) return { record: existing, created: false };
      const now = this.#now();
      const r = this.store.db
        .prepare(`INSERT INTO reflections (source_key, kind, status, only_user_input, in_chars, day, created_at) VALUES (?, ?, 'pendente', ?, ?, ?, ?) RETURNING ${COLS}`)
        .get(sourceKey, kind, onlyUserInput ? 1 : 0, Math.max(0, Math.floor(inChars)), localDay(now), now) as unknown as Row;
      return { record: toRow(r), created: true };
    });
  }

  finish(id: number, status: ReflectionStatus, data: ReflectionFinish = {}): ReflectionRow {
    const cur = this.get(id);
    if (!cur) throw new Error(`reflexão #${id} não existe`);
    const plan = data.plan === undefined ? cur.plan : data.plan;
    this.store.db
      .prepare(
        'UPDATE reflections SET status = ?, code = ?, title = ?, summary = ?, note_path = ?, plan = ?, made_memories = ?, made_plan = ?, made_skill = ?, out_chars = ?, duration_ms = ?, finished_at = ? WHERE id = ?',
      )
      .run(
        status,
        data.code === undefined ? cur.code : data.code,
        data.title === undefined ? cur.title : data.title,
        data.summary === undefined ? cur.summary : data.summary,
        data.notePath === undefined ? cur.notePath : data.notePath,
        plan ? JSON.stringify(plan) : null,
        data.madeMemories ?? cur.madeMemories,
        (data.madePlan ?? cur.madePlan) ? 1 : 0,
        (data.madeSkill ?? cur.madeSkill) ? 1 : 0,
        data.outChars ?? cur.outChars,
        data.durationMs === undefined ? cur.durationMs : data.durationMs,
        this.#now(),
        id,
      );
    return this.get(id)!;
  }

  /** Replaces the plan kept on a record (the task made from it is remembered here). */
  setPlan(id: number, plan: ReflectionPlan): void {
    this.store.db.prepare('UPDATE reflections SET plan = ? WHERE id = ?').run(JSON.stringify(plan), id);
  }

  get(id: number): ReflectionRow | undefined {
    const r = this.store.db.prepare(`SELECT ${COLS} FROM reflections WHERE id = ?`).get(id) as unknown as Row | undefined;
    return r ? toRow(r) : undefined;
  }

  byKey(sourceKey: string): ReflectionRow | undefined {
    const r = this.store.db.prepare(`SELECT ${COLS} FROM reflections WHERE source_key = ?`).get(sourceKey) as unknown as Row | undefined;
    return r ? toRow(r) : undefined;
  }

  /** How many records start with this key prefix (`tarefa:12:concluida`): the counter of a re-closed task. */
  countByPrefix(prefix: string): number {
    const r = this.store.db.prepare("SELECT count(*) AS n FROM reflections WHERE source_key = ? OR source_key LIKE ? ESCAPE '\\'").get(prefix, `${prefix.replace(/[\\%_]/g, '\\$&')}:%`) as unknown as { n: number };
    return Number(r.n);
  }

  /** Calls started today (local day): the daily ceiling counts these. */
  countToday(): number {
    const r = this.store.db.prepare(`SELECT count(*) AS n FROM reflections WHERE day = ? AND status IN ${CALL_STATUSES}`).get(localDay(this.#now())) as unknown as { n: number };
    return Number(r.n);
  }

  /** Input characters sent today (local day). */
  charsToday(): number {
    const r = this.store.db.prepare(`SELECT COALESCE(SUM(in_chars), 0) AS n FROM reflections WHERE day = ? AND status IN ${CALL_STATUSES}`).get(localDay(this.#now())) as unknown as { n: number };
    return Number(r.n);
  }

  /** When the last call started (for the spacing), or undefined. */
  lastCallAt(): number | undefined {
    const r = this.store.db.prepare(`SELECT MAX(created_at) AS t FROM reflections WHERE status IN ${CALL_STATUSES}`).get() as unknown as { t: number | null };
    return r.t ?? undefined;
  }

  /** A call is in flight (status `pendente`). */
  running(): boolean {
    const r = this.store.db.prepare("SELECT count(*) AS n FROM reflections WHERE status = 'pendente'").get() as unknown as { n: number };
    return Number(r.n) > 0;
  }

  /** `pendente` records left by a daemon that stopped mid-call are failed at start (no call survives a restart). */
  failStale(): number {
    const r = this.store.db
      .prepare("UPDATE reflections SET status = 'falhou', code = 'interrompida', finished_at = ? WHERE status = 'pendente'")
      .run(this.#now());
    return Number(r.changes);
  }

  /** Newest first. */
  list(limit = 50): ReflectionRow[] {
    const rows = this.store.db.prepare(`SELECT ${COLS} FROM reflections ORDER BY id DESC LIMIT ?`).all(Math.max(1, Math.min(limit, 100))) as unknown as Row[];
    return rows.map(toRow);
  }
}
