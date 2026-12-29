import type { Store } from '@jarbas/core';

/**
 * A counter per local day kept in the `kv` table (so a daemon restart, an undo or a rewritten record cannot reset it). One key per
 * counter name holds `day|count`; the first read of a new day starts over from zero.
 */
export class DayCounter {
  constructor(
    private readonly store: Pick<Store, 'db'>,
    private readonly name: string,
  ) {}

  get #key(): string {
    return `daycount:${this.name}`;
  }

  /** How many events were counted on `day` (`YYYY-MM-DD`, local). */
  count(day: string): number {
    const row = this.store.db.prepare('SELECT value FROM kv WHERE key = ?').get(this.#key) as { value: string } | undefined;
    if (!row) return 0;
    const [d, n] = row.value.split('|');
    return d === day ? Math.max(0, Number(n) || 0) : 0;
  }

  /** Counts one more event on `day`. */
  add(day: string): void {
    const n = this.count(day) + 1;
    this.store.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(this.#key, `${day}|${n}`);
  }
}
