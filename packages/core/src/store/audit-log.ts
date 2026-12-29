import { redactDeep } from '../redact';
import type { Store } from './store';

export type AuditActor = 'user' | 'brain' | 'rule' | 'system';

export interface AuditEntry {
  id: number;
  ts: number;
  actor: AuditActor;
  action: string;
  detail: string;
}

/**
 * Actions that arrive in bursts (keystrokes, periodic index rounds, a brain hammering a spent refusal budget). The first
 * event of a window gets its own row at once, as any other; the repeats are summed into ONE more row when the window
 * ends (`count`, `firstTs`, `lastTs`, the last detail). Rows are only ever appended.
 */
const BURSTS: Readonly<Record<string, { windowMs: number; key(d: Record<string, unknown>): string | undefined; sum?: string }>> = {
  send_keys: { windowMs: 60_000, key: (d) => String(d.sessionId), sum: 'bytes' },
  external_index_scan: { windowMs: 3_600_000, key: (d) => String(d.partial) },
  brain_refused: { windowMs: 60_000, key: (d) => (d.code === 'refusal_budget' ? 'refusal_budget' : undefined) },
};

interface Burst {
  actor: AuditActor;
  action: string;
  startedAt: number;
  count: number;
  firstTs: number;
  lastTs: number;
  total: number;
  detail: Record<string, unknown>;
  timer: ReturnType<typeof setTimeout>;
}

/** Bound on cached spawn actors; the cache is simply cleared when full. */
const SPAWN_CACHE_MAX = 10_000;

export class AuditLog {
  /** Found spawn actors never change (the table is append-only and the first row wins), so they are cached. */
  private readonly spawnActors = new Map<string, AuditActor>();
  private readonly bursts = new Map<string, Burst>();

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Values are redacted before serialization (redactDeep), never the serialized JSON: a pattern applied to the
   * JSON text could eat quotes or escapes and leave a row that is not valid JSON (which spawnActor would skip).
   */
  record(actor: AuditActor, action: string, detail: Record<string, unknown>): void {
    const rule = Object.hasOwn(BURSTS, action) ? BURSTS[action] : undefined;
    const part = rule?.key(detail);
    if (!rule || part === undefined) return this.insert(this.now(), actor, action, detail);
    const key = JSON.stringify([actor, action, part]);
    const now = this.now();
    const size = rule.sum === undefined ? 0 : Number(detail[rule.sum]) || 0;
    const open = this.bursts.get(key);
    if (open && now - open.startedAt < rule.windowMs) {
      if (open.count === 0) open.firstTs = now;
      open.count++;
      open.lastTs = now;
      open.total += size;
      open.detail = detail;
      return;
    }
    if (open) this.closeBurst(key);
    this.insert(now, actor, action, detail);
    const timer = setTimeout(() => {
      try {
        this.closeBurst(key);
      } catch {
        // the store closed without a flush: the first row of the burst is already there
      }
    }, rule.windowMs);
    timer.unref?.();
    this.bursts.set(key, { actor, action, startedAt: now, count: 0, firstTs: now, lastTs: now, total: 0, detail, timer });
  }

  /** Writes the pending burst rows; called before the store closes. */
  flush(): void {
    for (const key of [...this.bursts.keys()]) this.closeBurst(key);
  }

  private closeBurst(key: string): void {
    const b = this.bursts.get(key);
    if (!b) return;
    this.bursts.delete(key);
    clearTimeout(b.timer);
    if (b.count === 0) return;
    const sum = BURSTS[b.action]!.sum;
    const detail = { ...b.detail, ...(sum === undefined ? {} : { [sum]: b.total }), count: b.count, firstTs: b.firstTs, lastTs: b.lastTs };
    this.insert(b.lastTs, b.actor, b.action, detail);
  }

  private insert(ts: number, actor: AuditActor, action: string, detail: Record<string, unknown>): void {
    this.store.db
      .prepare('INSERT INTO audit (ts, actor, action, detail) VALUES (?, ?, ?, ?)')
      .run(ts, actor, action, JSON.stringify(redactDeep(detail)));
  }

  /**
   * Who spawned `sessionId`, from its `spawn_session` row (the first one wins). Derived from the append-only
   * audit log, so it is deterministic and survives restarts. Rows whose detail is not valid JSON are skipped.
   */
  spawnActor(sessionId: string): AuditActor | undefined {
    const cached = this.spawnActors.get(sessionId);
    if (cached) return cached;
    const row = this.store.db
      .prepare(
        "SELECT actor FROM audit WHERE action = 'spawn_session' " +
          "AND (CASE WHEN json_valid(detail) THEN json_extract(detail, '$.sessionId') END) = ? ORDER BY id LIMIT 1",
      )
      .get(sessionId) as { actor: AuditActor } | undefined;
    if (row) {
      if (this.spawnActors.size >= SPAWN_CACHE_MAX) this.spawnActors.clear();
      this.spawnActors.set(sessionId, row.actor);
    }
    return row?.actor;
  }

  list(limit = 100): AuditEntry[] {
    return this.store.db
      .prepare('SELECT id, ts, actor, action, detail FROM audit ORDER BY id LIMIT ?')
      .all(limit) as unknown as AuditEntry[];
  }
}
