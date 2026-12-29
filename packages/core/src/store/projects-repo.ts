import path from 'node:path';
import { realResolve } from '../paths';
import { normalizeRoot } from './rules-repo';
import type { Store } from './store';

export interface Project {
  /** Canonical key: links/junctions resolved (realpath), then normalized. Membership compares this exactly. */
  root: string;
  /** The path as the user gave it (resolved to absolute), for display only. */
  displayRoot: string;
  /**
   * The realpath at registration, case preserved (`root` is lowercased on Windows): where sessions are spawned.
   * Rows from before it was stored fall back to the realpath of their display root.
   */
  realRoot: string;
  name: string;
  createdAt: number;
}

interface Row { root: string; display_root: string | null; real_root: string | null; name: string; created_at: number }
const toProject = (r: Row): Project => ({
  root: r.root,
  displayRoot: r.display_root ?? r.root,
  realRoot: r.real_root ?? realResolve(r.display_root ?? r.root),
  name: r.name,
  createdAt: r.created_at,
});
const COLUMNS = 'root, display_root, real_root, name, created_at';

/** Canonical project key: realpath of the deepest existing ancestor (keeping any missing tail), normalized. */
export function canonicalRoot(root: string): string {
  return normalizeRoot(realResolve(root));
}

/** Projects the user explicitly registered. The brain may only spawn sessions inside these (Plan 2B). */
export class ProjectsRepo {
  constructor(private readonly store: Store) {}

  add(root: string, name: string, now: number): Project {
    const real = realResolve(root);
    const key = normalizeRoot(real);
    const lexical = normalizeRoot(root);
    const db = this.store.db;
    this.store.transaction(() => {
      // A row keyed lexically (registered before canonical keys, through a link) is superseded by the canonical one.
      if (lexical !== key) db.prepare('DELETE FROM projects WHERE root = ?').run(lexical);
      db.prepare(
        'INSERT INTO projects (root, display_root, real_root, name, created_at) VALUES (?, ?, ?, ?, ?) ' +
          'ON CONFLICT(root) DO UPDATE SET name = excluded.name, display_root = excluded.display_root, real_root = excluded.real_root',
      ).run(key, path.resolve(root), real, name, now);
    });
    return this.findByCanonical(key)!;
  }

  list(): Project[] {
    return (this.store.db.prepare(`SELECT ${COLUMNS} FROM projects ORDER BY name`).all() as unknown as Row[]).map(toProject);
  }

  /** The project whose canonical root is exactly that of `root` (a subdirectory is not a member). */
  findByCanonical(root: string): Project | undefined {
    const row = this.store.db.prepare(`SELECT ${COLUMNS} FROM projects WHERE root = ?`).get(canonicalRoot(root)) as unknown as
      | Row
      | undefined;
    return row ? toProject(row) : undefined;
  }

  has(root: string): boolean {
    return this.findByCanonical(root) !== undefined;
  }

  /** Removes by canonical key and by lexical key (rows registered before canonical keys, or whose path is gone). */
  remove(root: string): void {
    const db = this.store.db;
    this.store.transaction(() => {
      db.prepare('DELETE FROM projects WHERE root = ?').run(canonicalRoot(root));
      db.prepare('DELETE FROM projects WHERE root = ?').run(normalizeRoot(root));
    });
  }
}
