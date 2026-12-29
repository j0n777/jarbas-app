import { createHmac, randomBytes } from 'node:crypto';
import type { LearnedRule } from '../permission-gate';
import { normalizeRoot } from './rules-repo';
import type { Store } from './store';

const SALT_KEY = 'permission_salt';
const MAX_ROWS = 2000;

/**
 * How many times the user approved the same kind of command in a project, for the "leave it always allowed?" offer.
 * The command and the project path are never written: rows hold only a truncated HMAC of each (key = a random
 * per-installation salt in `kv`), so the database says nothing about what was run.
 */
export class PermissionCountsRepo {
  private salt: string | undefined;

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  /** Adds 1 and returns the new total. Only the HMAC of `kind\0value` is stored. */
  bump(projectRoot: string, kind: LearnedRule['kind'], value: string): number {
    const [project, fingerprint] = this.keys(projectRoot, kind, value);
    const row = this.store.db
      .prepare(
        `INSERT INTO permission_counts (project_key, fingerprint, count, last_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(project_key, fingerprint) DO UPDATE SET count = count + 1, last_at = excluded.last_at
         RETURNING count`,
      )
      .get(project, fingerprint, this.now()) as { count: number };
    this.trim();
    return row.count;
  }

  reset(projectRoot: string, kind: LearnedRule['kind'], value: string): void {
    const [project, fingerprint] = this.keys(projectRoot, kind, value);
    this.store.db.prepare('DELETE FROM permission_counts WHERE project_key = ? AND fingerprint = ?').run(project, fingerprint);
  }

  /** Silences the offer: the count restarts `extra` approvals below zero, so the next `bump` is `1 - extra`. */
  snooze(projectRoot: string, kind: LearnedRule['kind'], value: string, extra: number): void {
    const [project, fingerprint] = this.keys(projectRoot, kind, value);
    this.store.db
      .prepare(
        `INSERT INTO permission_counts (project_key, fingerprint, count, last_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(project_key, fingerprint) DO UPDATE SET count = excluded.count, last_at = excluded.last_at`,
      )
      .run(project, fingerprint, -Math.abs(Math.trunc(extra)), this.now());
    this.trim();
  }

  /** Oldest rows go first once there are more than MAX_ROWS. */
  private trim(): void {
    this.store.db
      .prepare(
        `DELETE FROM permission_counts WHERE rowid IN (
           SELECT rowid FROM permission_counts ORDER BY last_at ASC, rowid ASC
           LIMIT max(0, (SELECT COUNT(*) FROM permission_counts) - ?))`,
      )
      .run(MAX_ROWS);
  }

  private keys(projectRoot: string, kind: LearnedRule['kind'], value: string): [string, string] {
    const salt = this.saltValue();
    const mac = (domain: string, text: string) => createHmac('sha256', salt).update(`${domain}\0${text}`).digest('hex').slice(0, 32);
    return [mac('project', normalizeRoot(projectRoot)), mac('rule', `${kind}\0${value}`)];
  }

  private saltValue(): string {
    if (this.salt) return this.salt;
    const db = this.store.db;
    // INSERT OR IGNORE then read: two openers of the same database end up with the same salt
    db.prepare('INSERT OR IGNORE INTO kv (key, value) VALUES (?, ?)').run(SALT_KEY, randomBytes(16).toString('hex'));
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(SALT_KEY) as { value: string };
    this.salt = row.value;
    return row.value;
  }
}
