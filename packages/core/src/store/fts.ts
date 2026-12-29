import type { DatabaseSync } from 'node:sqlite';

/** FTS5 tables kept in sync with their content tables by triggers (migrations 6, 8 and 13). */
export const FTS_TABLES = ['messages_fts', 'memories_fts', 'task_notes_fts', 'vault_notes_fts'] as const;
const MAX_TOKENS = 16;

/**
 * A user (or model) query as an FTS5 expression that only matches text: every whitespace-separated token becomes a
 * quoted phrase (inner quotes doubled), so AND/OR/NOT/NEAR, `*`, `^`, `-` and column filters are never interpreted.
 * Tokens with nothing indexable (`*`, `"`) become empty phrases, which FTS5 ignores. Undefined when nothing is left.
 */
export function ftsQuery(text: string): string | undefined {
  const tokens = text
    .normalize('NFKC')
    .split(/\s+/u)
    .map((t) => t.replace(/[\u0000-\u001f\u007f]/g, ''))
    .filter((t) => t.length > 0)
    .slice(0, MAX_TOKENS);
  if (tokens.length === 0) return undefined;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
}

/** The full (O(n)) index-against-content check runs at most this often per database, unless the cheap probe objects. */
export const FTS_FULL_CHECK_INTERVAL_MS = 7 * 24 * 3600 * 1000;
const FTS_CHECKED_KEY = 'fts_full_check_at';
const SQLITE_CORRUPT = 11; // also SQLITE_CORRUPT_VTAB (267) once masked: what a failed FTS5 integrity-check raises

/** Whether an error says the index (or the file) is damaged, as opposed to busy/locked/read-only/full/I-O. */
function isCorruptionError(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  if (typeof code === 'number') return (code & 0xff) === SQLITE_CORRUPT;
  return /malformed|corrupt/i.test(err instanceof Error ? err.message : '');
}

/** Cheap probe, no tokenizing: one indexed document per content row (the `_docsize` shadow table), and the index answers a query. */
function cheapProbeOk(db: DatabaseSync, t: string): boolean {
  try {
    const content = db.prepare(`SELECT count(*) AS n FROM ${t.replace(/_fts$/, '')}`).get() as { n: number };
    const indexed = db.prepare(`SELECT count(*) AS n FROM ${t}_docsize`).get() as { n: number };
    if (content.n !== indexed.n) return false;
    db.prepare(`SELECT rowid FROM ${t} WHERE ${t} MATCH ? LIMIT 1`).all('"jarbas"');
    return true;
  } catch {
    return false;
  }
}

/**
 * Keeps the full-text indexes honest without paying O(n) at every open. Each table gets the cheap probe (row counts
 * against the content table plus one query); the full FTS5 integrity-check (index against content) runs only when the
 * probe objects or the last full check is older than FTS_FULL_CHECK_INTERVAL_MS. A table is rebuilt from its content
 * table only when that check reports damage (SQLITE_CORRUPT_VTAB, 267, is caught here: letting it reach Store.open
 * would quarantine the whole database). Any other failure (busy, locked, read-only, I/O) propagates untouched: it says
 * nothing about the index, and a rebuild under it would only hide or worsen it. A failing rebuild propagates too (the
 * database itself is damaged). Returns the tables that were rebuilt.
 */
export function ensureFtsHealthy(db: DatabaseSync, now: number = Date.now()): string[] {
  const rebuilt: string[] = [];
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(FTS_CHECKED_KEY) as { value: string } | undefined;
  const lastFull = row ? Number(row.value) : Number.NaN;
  const fresh = Number.isFinite(lastFull) && lastFull <= now && now - lastFull < FTS_FULL_CHECK_INTERVAL_MS;
  const due = !fresh; // never checked, expired, or stamped in the future (a clock that went back)
  let fullRan = false;
  for (const t of FTS_TABLES) {
    if (!due && cheapProbeOk(db, t)) continue;
    fullRan = true;
    try {
      db.exec(`INSERT INTO ${t}(${t}, rank) VALUES ('integrity-check', 1)`);
    } catch (err) {
      if (!isCorruptionError(err)) throw err;
      db.exec(`INSERT INTO ${t}(${t}) VALUES ('rebuild')`);
      rebuilt.push(t);
    }
  }
  if (fullRan) {
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(FTS_CHECKED_KEY, String(now));
  }
  return rebuilt;
}
