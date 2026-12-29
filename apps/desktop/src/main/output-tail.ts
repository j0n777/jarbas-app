/**
 * The last output of each session, kept in main so a reloaded renderer (crash reload, Ctrl+R in dev) gets its
 * terminals' recent history back (`output:snapshot`). Bounded: TAIL_UNITS UTF-16 units per session, MAX_TAILS
 * sessions (least recently written dropped) — at most ~32 MiB in the worst case.
 */
export const TAIL_UNITS = 256 * 1024;
export const MAX_TAILS = 64;

interface Tail {
  chunks: string[];
  units: number;
  seq: number;
}

const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

export class OutputTail {
  readonly #tails = new Map<string, Tail>();

  constructor(private readonly maxUnits = TAIL_UNITS) {}

  append(sessionId: string, seq: number, text: string): void {
    let t = this.#tails.get(sessionId);
    if (t && seq <= t.seq) return; // replayed
    if (!t) t = { chunks: [], units: 0, seq: 0 };
    // delete-then-set keeps insertion order = recency of writes
    this.#tails.delete(sessionId);
    this.#tails.set(sessionId, t);
    t.seq = seq;
    if (text.length > 0) {
      t.chunks.push(text);
      t.units += text.length;
      if (t.units > this.maxUnits) {
        let joined = t.chunks.join('');
        let start = joined.length - this.maxUnits;
        if (isLow(joined.charCodeAt(start))) start++;
        joined = joined.slice(start);
        t.chunks = [joined];
        t.units = joined.length;
      }
    }
    while (this.#tails.size > MAX_TAILS) {
      const oldest = this.#tails.keys().next().value as string;
      this.#tails.delete(oldest);
    }
  }

  snapshot(): { sessionId: string; seq: number; text: string }[] {
    return [...this.#tails].map(([sessionId, t]) => {
      const text = t.chunks.join('');
      t.chunks = text.length > 0 ? [text] : [];
      return { sessionId, seq: t.seq, text };
    });
  }

  clear(): void {
    this.#tails.clear();
  }
}
