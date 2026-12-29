/**
 * Per-session terminal output channel. Output never enters React state: a window subscribes and gets the buffered
 * backlog first, then live chunks. Raw bytes (xterm renders them), so nothing here is sanitized.
 *
 * The ring buffer is bounded by UTF-16 code-unit length (`string.length`): 2 Mi units (up to ~4 MiB of memory),
 * dropping the oldest text first. Chunks are deduplicated by `seq` (at or below the last seen seq = replay).
 */
export const MAX_OUTPUT_UNITS = 2 * 1024 * 1024;

export type OutputListener = (text: string) => void;

interface Buf {
  chunks: string[];
  units: number;
  lastSeq: number;
  listeners: Set<OutputListener>;
}

export class OutputBus {
  private readonly sessions = new Map<string, Buf>();

  constructor(private readonly maxUnits = MAX_OUTPUT_UNITS) {}

  private get(sessionId: string): Buf {
    let b = this.sessions.get(sessionId);
    if (!b) {
      b = { chunks: [], units: 0, lastSeq: 0, listeners: new Set() };
      this.sessions.set(sessionId, b);
    }
    return b;
  }

  /** Returns false when the chunk was a duplicate/stale (already seen seq) and was dropped. */
  publish(sessionId: string, seq: number, text: string): boolean {
    const b = this.get(sessionId);
    if (seq <= b.lastSeq) return false;
    b.lastSeq = seq;
    if (text.length === 0) return true;
    b.chunks.push(text);
    b.units += text.length;
    while (b.units > this.maxUnits) {
      const first = b.chunks[0] as string;
      const excess = b.units - this.maxUnits;
      if (first.length <= excess) {
        b.chunks.shift();
        b.units -= first.length;
      } else {
        b.chunks[0] = first.slice(excess);
        b.units -= excess;
      }
    }
    for (const l of [...b.listeners]) {
      try {
        l(text);
      } catch {
        // a faulty listener must not break the others
      }
    }
    return true;
  }

  /**
   * Seeds a session with main's snapshot (its tail up to `seq`). The bus started empty at page load and main records
   * every chunk before forwarding it, so a snapshot at least as new as what we have is a superset and replaces it.
   * Older snapshots are ignored. Live listeners are not re-fed (they mount after the snapshot in practice).
   */
  seed(sessionId: string, seq: number, text: string): void {
    const b = this.get(sessionId);
    if (seq < b.lastSeq) return;
    b.lastSeq = seq;
    const kept = text.length > this.maxUnits ? text.slice(text.length - this.maxUnits) : text;
    b.chunks = kept.length > 0 ? [kept] : [];
    b.units = kept.length;
  }

  /** Delivers the backlog (one string, if any) then live chunks. Returns the unsubscribe function. */
  subscribe(sessionId: string, cb: OutputListener): () => void {
    const b = this.get(sessionId);
    // Register first so nothing published while (or right after) the backlog is delivered is missed.
    b.listeners.add(cb);
    if (b.chunks.length > 0) {
      const backlog = b.chunks.join('');
      b.chunks = [backlog];
      try {
        cb(backlog);
      } catch {
        // a faulty listener must not break the subscription
      }
    }
    return () => {
      b.listeners.delete(cb);
    };
  }

  ids(): string[] {
    return [...this.sessions.keys()];
  }

  /** Highest seq seen across sessions (0 when none). */
  maxSeq(): number {
    let m = 0;
    for (const b of this.sessions.values()) m = Math.max(m, b.lastSeq);
    return m;
  }

  /** The daemon's sequence restarted (its database was reset): accept lower seqs again. Buffered text is kept. */
  resetSeqs(): void {
    for (const b of this.sessions.values()) b.lastSeq = 0;
  }

  /** Forget a session's buffer (session removed for good). Live listeners keep working. */
  clear(sessionId: string): void {
    const b = this.sessions.get(sessionId);
    if (!b) return;
    if (b.listeners.size === 0) this.sessions.delete(sessionId);
    else {
      b.chunks = [];
      b.units = 0;
    }
  }

  bufferedUnits(sessionId: string): number {
    return this.sessions.get(sessionId)?.units ?? 0;
  }
}
