import type { PermissionRequest, SessionEvent, StoredEvent } from '@jarbas/protocol';
import type { Store } from './store';

interface EventRow { seq: number; session_id: string; ts: number; payload: string }

const toStored = (r: EventRow): StoredEvent => ({
  seq: r.seq,
  sessionId: r.session_id,
  ts: r.ts,
  event: JSON.parse(r.payload) as SessionEvent,
});

export class EventLog {
  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  /** Durably appends (synchronous=FULL) and returns the stored event. */
  append(sessionId: string, event: SessionEvent): StoredEvent {
    const ts = this.now();
    const r = this.store.db
      .prepare('INSERT INTO events (session_id, ts, type, payload) VALUES (?, ?, ?, ?)')
      .run(sessionId, ts, event.type, JSON.stringify(event));
    return { seq: Number(r.lastInsertRowid), sessionId, ts, event };
  }

  since(seq: number, limit = 1000): StoredEvent[] {
    const rows = this.store.db
      .prepare('SELECT seq, session_id, ts, payload FROM events WHERE seq > ? ORDER BY seq LIMIT ?')
      .all(seq, limit) as unknown as EventRow[];
    return rows.map(toStored);
  }

  /** Replay page bounded by count and payload bytes; always returns at least one event when any exist. */
  sinceBounded(seq: number, limit: number, maxBytes: number): { events: StoredEvent[]; hasMore: boolean } {
    const rows = this.store.db
      .prepare('SELECT seq, session_id, ts, payload FROM events WHERE seq > ? ORDER BY seq LIMIT ?')
      .all(seq, limit + 1) as unknown as EventRow[];
    const events: StoredEvent[] = [];
    let bytes = 0;
    for (const row of rows.slice(0, limit)) {
      bytes += Buffer.byteLength(row.payload);
      if (events.length > 0 && bytes > maxBytes) return { events, hasMore: true };
      events.push(toStored(row));
    }
    return { events, hasMore: rows.length > limit };
  }

  unresolvedPermissionRequests(sessionId: string): PermissionRequest[] {
    const rows = this.store.db
      .prepare("SELECT payload FROM events WHERE session_id = ? AND type IN ('permission_request', 'permission_resolved') ORDER BY seq")
      .all(sessionId) as unknown as Array<{ payload: string }>;
    const open = new Map<string, PermissionRequest>();
    for (const { payload } of rows) {
      const e = JSON.parse(payload) as SessionEvent;
      if (e.type === 'permission_request') open.set(e.request.id, e.request);
      else if (e.type === 'permission_resolved') open.delete(e.requestId);
    }
    return [...open.values()];
  }

  /** The time of the session's newest event (output, tool use, anything), or undefined when it has none. */
  lastTs(sessionId: string): number | undefined {
    const r = this.store.db.prepare('SELECT MAX(ts) AS ts FROM events WHERE session_id = ?').get(sessionId) as unknown as { ts: number | null };
    return r.ts ?? undefined;
  }

  /** How many events of a type a session has (a count only; nothing is read back). */
  countByType(sessionId: string, type: SessionEvent['type']): number {
    const r = this.store.db.prepare('SELECT count(*) AS n FROM events WHERE session_id = ? AND type = ?').get(sessionId, type) as unknown as { n: number };
    return Number(r.n);
  }

  /** The `code` of the session's latest error event, if it has one (a code only; nothing else is read back). */
  lastErrorCode(sessionId: string): string | undefined {
    const row = this.store.db.prepare("SELECT payload FROM events WHERE session_id = ? AND type = 'error' ORDER BY seq DESC LIMIT 1").get(sessionId) as { payload: string } | undefined;
    if (!row) return undefined;
    try {
      const code = (JSON.parse(row.payload) as { code?: unknown }).code;
      return typeof code === 'string' ? code : undefined;
    } catch {
      return undefined;
    }
  }

  forSession(sessionId: string, limit = 200): StoredEvent[] {
    const rows = this.store.db
      .prepare(
        'SELECT * FROM (SELECT seq, session_id, ts, payload FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq',
      )
      .all(sessionId, limit) as unknown as EventRow[];
    return rows.map(toStored);
  }

  /** Output events of a session, newest first, read lazily so a caller can stop early. */
  *outputNewestFirst(sessionId: string): Generator<Extract<SessionEvent, { type: 'output' }>> {
    const rows = this.store.db
      .prepare("SELECT payload FROM events WHERE session_id = ? AND type = 'output' ORDER BY seq DESC")
      .iterate(sessionId) as Iterable<{ payload: string }>;
    for (const { payload } of rows) {
      const e = JSON.parse(payload) as SessionEvent;
      if (e.type === 'output') yield e;
    }
  }

  lastSeq(): number {
    const row = this.store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS last FROM events').get() as { last: number };
    return row.last;
  }
}
