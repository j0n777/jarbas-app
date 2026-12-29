import { SOUL_MAX } from '@jarbas/protocol';
import { stripControl } from '../text';
import type { Store } from './store';

export const SOUL_KEY = 'soul';

/** The Alma (spec 3M §1.2): style preferences, edited only through the interface, ≤ 2 000 characters. */
export class SoulRepo {
  constructor(private readonly store: Store) {}

  get(): string {
    const row = this.store.db.prepare('SELECT value FROM kv WHERE key = ?').get(SOUL_KEY) as unknown as { value: string } | undefined;
    return row?.value ?? '';
  }

  /** Cleans (control characters out, trimmed) and stores; empty clears it. Throws a PT-BR error above SOUL_MAX. */
  set(raw: string): string {
    const text = stripControl(raw).trim();
    if (text.length > SOUL_MAX) throw new Error(`a Alma tem no máximo 2.000 caracteres (tem ${text.length})`);
    if (text === '') this.store.db.prepare('DELETE FROM kv WHERE key = ?').run(SOUL_KEY);
    else
      this.store.db
        .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(SOUL_KEY, text);
    return text;
  }
}
