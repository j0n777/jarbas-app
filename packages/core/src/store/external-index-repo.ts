import { SESSION_NAME_MAX } from '@jarbas/protocol';
import type { Store } from './store';

export type ScannedProvider = 'claude' | 'codex' | 'opencode';

/** One session of another tool as the index knows it: metadata only, never a message. */
export interface IndexRow {
  provider: ScannedProvider;
  externalId: string;
  /** The tool's own title (never edited by Jarbas). */
  title: string;
  cwd?: string;
  startedAt: number;
  updatedAt: number;
  bytes: number;
  /** The session file relative to the home, with `/`. */
  fileRel: string;
  fileMtime: number;
  fileSize: number;
  /** The user's own name for it (external_alias). */
  alias?: string;
}

interface DbRow {
  provider: ScannedProvider;
  external_id: string;
  title: string;
  cwd: string | null;
  started_at: number;
  updated_at: number;
  bytes: number;
  file_rel: string;
  file_mtime: number;
  file_size: number;
  alias?: string | null;
}

const toRow = (r: DbRow): IndexRow => ({
  provider: r.provider,
  externalId: r.external_id,
  title: r.title,
  ...(r.cwd !== null ? { cwd: r.cwd } : {}),
  startedAt: r.started_at,
  updatedAt: r.updated_at,
  bytes: r.bytes,
  fileRel: r.file_rel,
  fileMtime: r.file_mtime,
  fileSize: r.file_size,
  ...(r.alias !== undefined && r.alias !== null ? { alias: r.alias } : {}),
});

const PROVIDERS: readonly ScannedProvider[] = ['claude', 'codex', 'opencode'];

/** The persistent index of the other tools' sessions (Item 0): rows, per-file negative verdicts and the user's aliases. */
export class ExternalIndexRepo {
  constructor(private readonly store: Store) {}

  upsert(row: Omit<IndexRow, 'alias'>, now: number): void {
    // a file now holding another id replaces the old row (the unique index is per file)
    this.store.db.prepare('DELETE FROM external_index WHERE provider = ? AND file_rel = ? AND external_id <> ?').run(row.provider, row.fileRel, row.externalId);
    this.store.db
      .prepare(
        `INSERT INTO external_index (provider, external_id, title, cwd, started_at, updated_at, bytes, file_rel, file_mtime, file_size, seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, external_id) DO UPDATE SET title = excluded.title, cwd = excluded.cwd, started_at = excluded.started_at,
           updated_at = excluded.updated_at, bytes = excluded.bytes, file_rel = excluded.file_rel, file_mtime = excluded.file_mtime,
           file_size = excluded.file_size, seen_at = excluded.seen_at`,
      )
      .run(row.provider, row.externalId, row.title, row.cwd ?? null, row.startedAt, row.updatedAt, row.bytes, row.fileRel, row.fileMtime, row.fileSize, now);
    // a file that was a negative verdict is now a session
    this.store.db.prepare('DELETE FROM external_skips WHERE provider = ? AND file_rel = ?').run(row.provider, row.fileRel);
  }

  upsertMany(rows: readonly Omit<IndexRow, 'alias'>[], now: number): void {
    this.store.transaction(() => {
      for (const r of rows) this.upsert(r, now);
    });
  }

  get(provider: ScannedProvider, externalId: string): IndexRow | undefined {
    const r = this.store.db
      .prepare('SELECT i.*, a.alias AS alias FROM external_index i LEFT JOIN external_alias a ON a.provider = i.provider AND a.external_id = i.external_id WHERE i.provider = ? AND i.external_id = ?')
      .get(provider, externalId) as DbRow | undefined;
    return r ? toRow(r) : undefined;
  }

  /** Most recent first (by the file's last update). */
  list(o: { provider?: ScannedProvider; limit?: number; cwds?: readonly string[] } = {}): IndexRow[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (o.provider !== undefined) {
      where.push('i.provider = ?');
      args.push(o.provider);
    }
    if (o.cwds !== undefined) {
      if (o.cwds.length === 0) return [];
      where.push(`i.cwd IN (${o.cwds.map(() => '?').join(',')})`);
      args.push(...o.cwds);
    }
    let sql = 'SELECT i.*, a.alias AS alias FROM external_index i LEFT JOIN external_alias a ON a.provider = i.provider AND a.external_id = i.external_id';
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`;
    sql += ' ORDER BY i.updated_at DESC, i.external_id';
    if (o.limit !== undefined) {
      sql += ' LIMIT ?';
      args.push(o.limit);
    }
    return (this.store.db.prepare(sql).all(...args) as unknown as DbRow[]).map(toRow);
  }

  /** The (mtime,size) already judged per file (a session row or a skip): a file with the same pair is not read again. */
  verdicts(provider: ScannedProvider): Map<string, { mtime: number; size: number; skip: boolean }> {
    const out = new Map<string, { mtime: number; size: number; skip: boolean }>();
    const rows = this.store.db.prepare('SELECT file_rel, file_mtime, file_size FROM external_index WHERE provider = ?').all(provider) as { file_rel: string; file_mtime: number; file_size: number }[];
    for (const r of rows) out.set(r.file_rel, { mtime: r.file_mtime, size: r.file_size, skip: false });
    const skips = this.store.db.prepare('SELECT file_rel, file_mtime, file_size FROM external_skips WHERE provider = ?').all(provider) as { file_rel: string; file_mtime: number; file_size: number }[];
    for (const r of skips) out.set(r.file_rel, { mtime: r.file_mtime, size: r.file_size, skip: true });
    return out;
  }

  markSkip(provider: ScannedProvider, fileRel: string, mtime: number, size: number): void {
    this.store.db
      .prepare(
        `INSERT INTO external_skips (provider, file_rel, file_mtime, file_size) VALUES (?, ?, ?, ?)
         ON CONFLICT(provider, file_rel) DO UPDATE SET file_mtime = excluded.file_mtime, file_size = excluded.file_size`,
      )
      .run(provider, fileRel, mtime, size);
  }

  /** Drops the rows and the skips whose file is no longer in `keep`; returns how many rows went. */
  removeMissing(provider: ScannedProvider, keep: ReadonlySet<string>): number {
    return this.store.transaction(() => {
      const rows = this.store.db.prepare('SELECT file_rel FROM external_index WHERE provider = ?').all(provider) as { file_rel: string }[];
      const skips = this.store.db.prepare('SELECT file_rel FROM external_skips WHERE provider = ?').all(provider) as { file_rel: string }[];
      const goneRows = rows.filter((r) => !keep.has(r.file_rel)).map((r) => r.file_rel);
      const goneSkips = skips.filter((r) => !keep.has(r.file_rel)).map((r) => r.file_rel);
      for (let i = 0; i < goneRows.length; i += 500) {
        const batch = goneRows.slice(i, i + 500);
        this.store.db.prepare(`DELETE FROM external_index WHERE provider = ? AND file_rel IN (${batch.map(() => '?').join(',')})`).run(provider, ...batch);
      }
      for (let i = 0; i < goneSkips.length; i += 500) {
        const batch = goneSkips.slice(i, i + 500);
        this.store.db.prepare(`DELETE FROM external_skips WHERE provider = ? AND file_rel IN (${batch.map(() => '?').join(',')})`).run(provider, ...batch);
      }
      return goneRows.length;
    });
  }

  counts(): { total: number; byProvider: Record<ScannedProvider, number> } {
    const byProvider: Record<ScannedProvider, number> = { claude: 0, codex: 0, opencode: 0 };
    const rows = this.store.db.prepare('SELECT provider, COUNT(*) AS n FROM external_index GROUP BY provider').all() as { provider: ScannedProvider; n: number }[];
    let total = 0;
    for (const r of rows) {
      if (PROVIDERS.includes(r.provider)) byProvider[r.provider] = r.n;
      total += r.n;
    }
    return { total, byProvider };
  }

  /** Folders with the most sessions first (ties by name). */
  folders(limit: number): { cwd: string; count: number }[] {
    return this.store.db
      .prepare('SELECT cwd, COUNT(*) AS count FROM external_index WHERE cwd IS NOT NULL GROUP BY cwd ORDER BY count DESC, cwd LIMIT ?')
      .all(limit) as { cwd: string; count: number }[];
  }

  /** Drops the index and the negative verdicts; the user's aliases stay. */
  purge(): void {
    this.store.transaction(() => {
      this.store.db.exec('DELETE FROM external_index');
      this.store.db.exec('DELETE FROM external_skips');
    });
  }

  setAlias(provider: ScannedProvider, externalId: string, alias: string | null, now: number): void {
    if (alias === null) {
      this.store.db.prepare('DELETE FROM external_alias WHERE provider = ? AND external_id = ?').run(provider, externalId);
      return;
    }
    if (alias.length < 1 || alias.length > SESSION_NAME_MAX) throw new Error('alias inválido');
    this.store.db
      .prepare(
        `INSERT INTO external_alias (provider, external_id, alias, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(provider, external_id) DO UPDATE SET alias = excluded.alias, updated_at = excluded.updated_at`,
      )
      .run(provider, externalId, alias, now);
  }

  aliasOf(provider: ScannedProvider, externalId: string): string | undefined {
    const r = this.store.db.prepare('SELECT alias FROM external_alias WHERE provider = ? AND external_id = ?').get(provider, externalId) as { alias: string } | undefined;
    return r?.alias;
  }
}
