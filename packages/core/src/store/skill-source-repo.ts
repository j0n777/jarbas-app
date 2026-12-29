import { SKILL_SOURCES_MAX, SkillSource, type SkillSourceRecord } from '@jarbas/protocol';
import type { Store } from './store';

export type SkillSourceErrorCode = 'invalid' | 'duplicate' | 'too_many' | 'unknown';
export class SkillSourceError extends Error {
  constructor(
    readonly code: SkillSourceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SkillSourceError';
  }
}

interface Row {
  id: number;
  kind: string;
  owner: string | null;
  repo: string | null;
  ref: string | null;
  added_at: number;
}
const toRecord = (r: Row): SkillSourceRecord => ({ id: r.id, kind: r.kind as 'github' | 'hermes', owner: r.owner, repo: r.repo, ref: r.ref, addedAt: r.added_at });

/** The sources the user allows (at most SKILL_SOURCES_MAX). The list starts empty: nothing is pre-registered. */
export class SkillSourceRepo {
  readonly #now: () => number;

  constructor(
    private readonly store: Store,
    opts: { now?: () => number } = {},
  ) {
    this.#now = opts.now ?? Date.now;
  }

  list(): SkillSourceRecord[] {
    return (this.store.db.prepare('SELECT id, kind, owner, repo, ref, added_at FROM skill_sources ORDER BY id').all() as unknown as Row[]).map(toRecord);
  }

  get(id: number): SkillSourceRecord | undefined {
    const r = this.store.db.prepare('SELECT id, kind, owner, repo, ref, added_at FROM skill_sources WHERE id = ?').get(id) as unknown as Row | undefined;
    return r ? toRecord(r) : undefined;
  }

  add(input: unknown): SkillSourceRecord {
    const parsed = SkillSource.safeParse(input);
    if (!parsed.success) throw new SkillSourceError('invalid', 'fonte de skills inválida');
    const s = parsed.data;
    return this.store.transaction(() => {
      const n = (this.store.db.prepare('SELECT count(*) AS n FROM skill_sources').get() as { n: number }).n;
      if (n >= SKILL_SOURCES_MAX) throw new SkillSourceError('too_many', `no máximo ${SKILL_SOURCES_MAX} fontes`);
      const owner = s.kind === 'github' ? s.owner : null;
      const repo = s.kind === 'github' ? s.repo : null;
      const ref = s.kind === 'github' ? s.ref : null;
      const dup = this.store.db
        .prepare("SELECT 1 AS x FROM skill_sources WHERE kind = ? AND COALESCE(owner, '') = ? AND COALESCE(repo, '') = ? AND COALESCE(ref, '') = ?")
        .get(s.kind, owner ?? '', repo ?? '', ref ?? '');
      if (dup) throw new SkillSourceError('duplicate', 'essa fonte já está na lista');
      const row = this.store.db
        .prepare('INSERT INTO skill_sources (kind, owner, repo, ref, added_at) VALUES (?, ?, ?, ?, ?) RETURNING id, kind, owner, repo, ref, added_at')
        .get(s.kind, owner, repo, ref, this.#now()) as unknown as Row;
      return toRecord(row);
    });
  }

  remove(id: number): boolean {
    return Number(this.store.db.prepare('DELETE FROM skill_sources WHERE id = ?').run(id).changes) > 0;
  }
}
