import { ftsQuery } from './fts';
import type { Store } from './store';

/** What `buscar_nota` sees of a note: the path, the title and a short excerpt, never more. */
export const VAULT_SNIPPET_MAX = 300;
/** The part of a note kept for the topics list of the map (frontmatter + first lines). */
const HEAD_CHARS = 1200;

export interface VaultNoteInput {
  /** Relative to the vault, with `/`. */
  path: string;
  title: string;
  mtime: number;
  size: number;
  tainted: boolean;
  /** raw | wiki | outputs | reflexoes | tarefas | jarbas (the rest of `Jarbas/`) | fora (anywhere else in the vault). */
  area: string;
  body: string;
}

export interface VaultHit {
  path: string;
  title: string;
  snippet: string;
  mtime: number;
  tainted: boolean;
  area: string;
}

export interface VaultListed {
  path: string;
  title: string;
  mtime: number;
  /** The first characters of the indexed text (frontmatter included): enough for the map's one-line summary. */
  head: string;
}

interface HitRow {
  path: string;
  title: string;
  snippet: string;
  mtime: number;
  tainted: number;
  area: string;
}

/**
 * The search index of the user's vault (Front 3): derived data — rebuilt by scanning the notes, never the source of
 * truth. Full-text over title and body (accent and case insensitive), the same literal query rules as every other
 * search (`ftsQuery`: no FTS operators).
 */
export class VaultIndexRepo {
  constructor(private readonly store: Store) {}

  /** Inserts or replaces the note at `path` (the FTS triggers keep the index in step). */
  upsert(n: VaultNoteInput): void {
    this.store.db
      .prepare(
        'INSERT INTO vault_notes (path, title, mtime, size, tainted, area, body) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(path) DO UPDATE SET title = excluded.title, mtime = excluded.mtime, size = excluded.size, tainted = excluded.tainted, area = excluded.area, body = excluded.body',
      )
      .run(n.path, n.title, n.mtime, n.size, n.tainted ? 1 : 0, n.area, n.body);
  }

  remove(path: string): void {
    this.store.db.prepare('DELETE FROM vault_notes WHERE path = ?').run(path);
  }

  /** Every indexed note's mtime and size, to skip the unchanged ones on the next scan. */
  signatures(): Map<string, { mtime: number; size: number; area: string }> {
    const rows = this.store.db.prepare('SELECT path, mtime, size, area FROM vault_notes').all() as { path: string; mtime: number; size: number; area: string }[];
    return new Map(rows.map((r) => [r.path, { mtime: r.mtime, size: r.size, area: r.area }]));
  }

  count(): number {
    return (this.store.db.prepare('SELECT count(*) AS n FROM vault_notes').get() as { n: number }).n;
  }

  /** Counts per area, for the map. */
  countsByArea(): Record<string, number> {
    const rows = this.store.db.prepare('SELECT area, count(*) AS n FROM vault_notes GROUP BY area').all() as { area: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.area, r.n]));
  }

  /** Empties the index (the notes are untouched; the next scan rebuilds it). */
  clear(): void {
    this.store.db.exec('DELETE FROM vault_notes');
  }

  /** Best matches first. Empty for a query with nothing indexable. */
  search(query: string, opts: { area?: string; limit?: number } = {}): VaultHit[] {
    const match = ftsQuery(query);
    if (match === undefined) return [];
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 5)));
    const areaSql = opts.area !== undefined ? 'AND n.area = ? ' : '';
    const args: (string | number)[] = [match, ...(opts.area !== undefined ? [opts.area] : []), limit];
    const rows = this.store.db
      .prepare(
        "SELECT n.path AS path, n.title AS title, snippet(vault_notes_fts, 1, '', '', '…', 32) AS snippet, n.mtime AS mtime, n.tainted AS tainted, n.area AS area " +
          'FROM vault_notes_fts JOIN vault_notes n ON n.id = vault_notes_fts.rowid ' +
          `WHERE vault_notes_fts MATCH ? ${areaSql}ORDER BY bm25(vault_notes_fts, 5.0, 1.0) LIMIT ?`,
      )
      .all(...args) as unknown as HitRow[];
    return rows.map((r) => ({
      path: r.path,
      title: r.title,
      snippet: r.snippet.length > VAULT_SNIPPET_MAX ? `${r.snippet.slice(0, VAULT_SNIPPET_MAX - 1)}…` : r.snippet,
      mtime: r.mtime,
      tainted: r.tainted === 1,
      area: r.area,
    }));
  }

  /** Notes of one area (or of the areas listed), newest first, with the head of their text. */
  list(areas: readonly string[], limit: number, order: 'recent' | 'title' = 'recent'): VaultListed[] {
    if (areas.length === 0) return [];
    const marks = areas.map(() => '?').join(', ');
    const sort = order === 'recent' ? 'mtime DESC, path' : 'title COLLATE NOCASE, path';
    const rows = this.store.db
      .prepare(`SELECT path, title, mtime, substr(body, 1, ${HEAD_CHARS}) AS head FROM vault_notes WHERE area IN (${marks}) ORDER BY ${sort} LIMIT ?`)
      .all(...areas, Math.max(0, Math.floor(limit))) as { path: string; title: string; mtime: number; head: string }[];
    return rows.map((r) => ({ path: r.path, title: r.title, mtime: r.mtime, head: r.head }));
  }

  /** Top-level folders of the vault (outside `Jarbas/`) with their note counts. */
  topFolders(): { name: string; notes: number }[] {
    const rows = this.store.db.prepare("SELECT path FROM vault_notes WHERE area = 'fora'").all() as { path: string }[];
    const counts = new Map<string, number>();
    for (const { path } of rows) {
      const i = path.indexOf('/');
      const top = i === -1 ? '' : path.slice(0, i);
      counts.set(top, (counts.get(top) ?? 0) + 1);
    }
    return [...counts.entries()].map(([name, notes]) => ({ name, notes })).sort((a, b) => b.notes - a.notes || a.name.localeCompare(b.name));
  }
}
