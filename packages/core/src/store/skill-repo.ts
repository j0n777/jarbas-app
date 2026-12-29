import { SKILL_HISTORY_KEEP, SKILL_NAME_RE, type SkillOrigin, type SkillState } from '@jarbas/protocol';
import type { Store } from './store';

export type SkillRepoErrorCode = 'invalid_name' | 'invalid_hash' | 'unknown';
export class SkillRepoError extends Error {
  constructor(
    readonly code: SkillRepoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SkillRepoError';
  }
}

/** What the database knows about an installed skill: origin, version and flags. The files live in the skill base on disk. */
export interface SkillRecord {
  name: string;
  origin: SkillOrigin;
  sourceKind: 'github' | 'hermes' | null;
  sourceId: number | null;
  /** The commit a GitHub skill was installed from (full SHA). */
  sourceRefSha: string | null;
  /** `owner/repo@sha12` or `Hermes`; shown to the user, never used to fetch. */
  sourceLabel: string | null;
  description: string;
  /** sha12 of the installed package. */
  versionSha: string;
  /** Full SHA-256 of the installed package (what the disk is verified against). */
  contentSha: string;
  installedAt: number;
  updatedAt: number;
  available: boolean;
  automatic: boolean;
  state: SkillState;
}
export interface SkillVersion {
  versionSha: string;
  contentSha: string;
  at: number;
}
export interface SkillInstallInput {
  name: string;
  origin: SkillOrigin;
  source?: { kind: 'github' | 'hermes'; id: number | null; refSha: string | null; label: string } | undefined;
  description: string;
  contentSha: string;
}

interface Row {
  name: string;
  origin: string;
  kind_source: string | null;
  source_id: number | null;
  source_ref_sha: string | null;
  source_label: string | null;
  description: string;
  version_sha: string;
  content_sha: string;
  installed_at: number;
  updated_at: number;
  available: number;
  automatic: number;
  state: string;
}
const COLS = 'name, origin, kind_source, source_id, source_ref_sha, source_label, description, version_sha, content_sha, installed_at, updated_at, available, automatic, state';
const toRecord = (r: Row): SkillRecord => ({
  name: r.name,
  origin: r.origin as SkillOrigin,
  sourceKind: r.kind_source as SkillRecord['sourceKind'],
  sourceId: r.source_id,
  sourceRefSha: r.source_ref_sha,
  sourceLabel: r.source_label,
  description: r.description,
  versionSha: r.version_sha,
  contentSha: r.content_sha,
  installedAt: r.installed_at,
  updatedAt: r.updated_at,
  available: r.available === 1,
  automatic: r.automatic === 1,
  state: r.state as SkillState,
});
const SHA256 = /^[0-9a-f]{64}$/;
const checkName = (name: string): void => {
  if (!SKILL_NAME_RE.test(name)) throw new SkillRepoError('invalid_name', 'nome de skill inválido');
};

type VersionRow = { version_sha: string; content_sha: string; at: number };
const toVersion = (r: VersionRow): SkillVersion => ({ versionSha: r.version_sha, contentSha: r.content_sha, at: r.at });

/** The installed skills' metadata. The Jarbas' source of truth for origin and hash; nothing in the skill folder is trusted for it. */
export class SkillRepo {
  readonly #now: () => number;

  constructor(
    private readonly store: Store,
    opts: { now?: () => number } = {},
  ) {
    this.#now = opts.now ?? Date.now;
  }

  /** Joins the caller's transaction when there is one (the skills service installs a proposal and a record together). */
  #tx<T>(fn: () => T): T {
    return this.store.db.isTransaction ? fn() : this.store.transaction(fn);
  }

  get(name: string): SkillRecord | undefined {
    const r = this.store.db.prepare(`SELECT ${COLS} FROM skills WHERE name = ?`).get(name) as unknown as Row | undefined;
    return r ? toRecord(r) : undefined;
  }

  list(): SkillRecord[] {
    return (this.store.db.prepare(`SELECT ${COLS} FROM skills ORDER BY name`).all() as unknown as Row[]).map(toRecord);
  }

  /**
   * Upsert and version history in one `BEGIN IMMEDIATE`. A new skill starts available to sessions and not automatic; an update
   * keeps the user's flags and the install date, and puts the skill back in the `ok` state (what was approved is what is on disk).
   */
  install(input: SkillInstallInput): SkillRecord {
    checkName(input.name);
    if (!SHA256.test(input.contentSha)) throw new SkillRepoError('invalid_hash', 'hash de skill inválido');
    return this.#tx(() => {
      const now = this.#now();
      const versionSha = input.contentSha.slice(0, 12);
      const src = input.source;
      this.store.db
        .prepare(
          `INSERT INTO skills (name, origin, kind_source, source_id, source_ref_sha, source_label, description, version_sha, content_sha, installed_at, updated_at, available, automatic, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'ok')
           ON CONFLICT(name) DO UPDATE SET origin = excluded.origin, kind_source = excluded.kind_source, source_id = excluded.source_id,
             source_ref_sha = excluded.source_ref_sha, source_label = excluded.source_label, description = excluded.description,
             version_sha = excluded.version_sha, content_sha = excluded.content_sha, updated_at = excluded.updated_at, state = 'ok'`,
        )
        .run(input.name, input.origin, src?.kind ?? null, src?.id ?? null, src?.refSha ?? null, src?.label ?? null, input.description, versionSha, input.contentSha, now, now);
      const last = this.store.db.prepare('SELECT content_sha FROM skill_versions WHERE name = ? ORDER BY id DESC LIMIT 1').get(input.name) as { content_sha: string } | undefined;
      if (last?.content_sha !== input.contentSha) {
        this.store.db.prepare('INSERT INTO skill_versions (name, version_sha, content_sha, at) VALUES (?, ?, ?, ?)').run(input.name, versionSha, input.contentSha, now);
      }
      // the current version plus the SKILL_HISTORY_KEEP before it
      this.store.db
        .prepare('DELETE FROM skill_versions WHERE name = ? AND id NOT IN (SELECT id FROM skill_versions WHERE name = ? ORDER BY id DESC LIMIT ?)')
        .run(input.name, input.name, SKILL_HISTORY_KEEP + 1);
      return this.get(input.name)!;
    });
  }

  /** Removes the row; the version history stays (the disk keeps the old versions too, so a removal can be reverted). */
  remove(name: string): boolean {
    checkName(name);
    return Number(this.store.db.prepare('DELETE FROM skills WHERE name = ?').run(name).changes) > 0;
  }

  setFlags(name: string, flags: { available?: boolean; automatic?: boolean }): SkillRecord {
    checkName(name);
    return this.#tx(() => {
      const cur = this.get(name);
      if (!cur) throw new SkillRepoError('unknown', 'skill desconhecida');
      this.store.db
        .prepare('UPDATE skills SET available = ?, automatic = ?, updated_at = ? WHERE name = ?')
        .run((flags.available ?? cur.available) ? 1 : 0, (flags.automatic ?? cur.automatic) ? 1 : 0, this.#now(), name);
      return this.get(name)!;
    });
  }

  setState(name: string, state: SkillState): void {
    checkName(name);
    this.store.db.prepare('UPDATE skills SET state = ? WHERE name = ?').run(state, name);
  }

  /** The versions before the installed one (newest first), at most SKILL_HISTORY_KEEP. */
  history(name: string): SkillVersion[] {
    checkName(name);
    const rows = this.store.db.prepare('SELECT version_sha, content_sha, at FROM skill_versions WHERE name = ? ORDER BY id DESC LIMIT ? OFFSET 1').all(name, SKILL_HISTORY_KEEP) as unknown as VersionRow[];
    return rows.map(toVersion);
  }

  /** Every version kept for a name, newest first, the installed one included (to find one to restore). */
  versions(name: string): SkillVersion[] {
    checkName(name);
    return (this.store.db.prepare('SELECT version_sha, content_sha, at FROM skill_versions WHERE name = ? ORDER BY id DESC').all(name) as unknown as VersionRow[]).map(toVersion);
  }
}
