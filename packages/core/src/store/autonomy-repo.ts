import { AUTONOMY_MAX_PROJECTS, AutonomyLevel, type AutonomyState, DEFAULT_AUTONOMY, mostRestrictive, resolveSessionLevel } from '@jarbas/protocol';
import { realResolveStrict } from '../paths';
import { canonicalRoot } from './projects-repo';
import { normalizeRoot } from './rules-repo';
import type { Store } from './store';

const GLOBAL_KEY = 'autonomy:global';
const PROJECT_PREFIX = 'autonomy:project:';
/** `:` + 1: every project key sorts in [PROJECT_PREFIX, PROJECT_END). */
const PROJECT_END = 'autonomy:project;';

/** What the session-root lookup needs of a project (ProjectsRepo's Project fits). */
export interface AutonomyProject {
  root: string;
  displayRoot: string;
  realRoot: string;
}

/**
 * A stored value that is not a level reads as "perguntar" (fail closed: a corrupt value never gives more autonomy, not
 * even the shipped default, which is "automático" since 17/11).
 */
function level(value: string): AutonomyLevel {
  const r = AutonomyLevel.safeParse(value);
  return r.success ? r.data : 'perguntar';
}

/** The level that lets less run without asking (protocol's, re-exported for the daemon side). */
export { mostRestrictive };

/**
 * The level for a session root (spec 3M §5.1, Task 17 ruling F7): protocol's resolveSessionLevel with the daemon's
 * normalizeRoot. The one rule shared by the Claude gate / claude preset mode (AutonomyRepo.forSessionRoot), the brain
 * policy, the autonomy service's risk check and the interface.
 *
 * The root is matched by its realpath, like the projects (which store theirs): a symlink/junction, an 8.3 short name or a
 * `\?\` prefix reaches its own project, and a link that merely *sits* inside a project but leads elsewhere does not
 * borrow the project's level. A root that cannot be resolved fails closed: outside every project, never above "perguntar".
 */
export function sessionAutonomyLevel(
  sessionRoot: string,
  projects: readonly AutonomyProject[],
  own: (root: string) => AutonomyLevel | undefined,
  global: AutonomyLevel,
): AutonomyLevel {
  const real = realResolveStrict(sessionRoot);
  if (real === undefined) return mostRestrictive(global, 'perguntar');
  return resolveSessionLevel(real, projects, own, global, { windows: process.platform === 'win32', normalize: normalizeRoot });
}

/**
 * Autonomy levels (spec 3M §5.1) in Jarbas' own kv table, never inside a project (a session cannot give itself
 * autonomy): a global default and per-project overrides keyed by the canonical project root. Holds levels only; nothing
 * here logs or audits values.
 */
export class AutonomyRepo {
  constructor(private readonly store: Store) {}

  global(): AutonomyLevel {
    const v = this.#get(GLOBAL_KEY);
    return v === undefined ? DEFAULT_AUTONOMY : level(v);
  }

  /** The project's own level (canonical root), or undefined when it follows the global default. */
  override(root: string): AutonomyLevel | undefined {
    const v = this.#get(PROJECT_PREFIX + normalizeRoot(root));
    return v === undefined ? undefined : level(v);
  }

  /** The level that applies: the project's own, else the global default (null = no project). */
  effective(root: string | null): AutonomyLevel {
    return (root === null ? undefined : this.override(root)) ?? this.global();
  }

  /**
   * The level for a session, whose projectRoot is the case-preserved real root (sessionAutonomyLevel: own level of an exact
   * match; otherwise the more restrictive of the deepest enclosing own level and the global default).
   */
  forSessionRoot(sessionRoot: string, projects: readonly AutonomyProject[]): AutonomyLevel {
    return sessionAutonomyLevel(sessionRoot, projects, (root) => this.override(root), this.global());
  }

  /** One consistent snapshot (global and overrides read in the same transaction). */
  state(): AutonomyState {
    return this.store.transaction(() => {
      const rows = this.store.db
        .prepare('SELECT key, value FROM kv WHERE key >= ? AND key < ? ORDER BY key LIMIT ?')
        .all(PROJECT_PREFIX, PROJECT_END, AUTONOMY_MAX_PROJECTS) as unknown as { key: string; value: string }[];
      return { global: this.global(), projects: Object.fromEntries(rows.map((r) => [r.key.slice(PROJECT_PREFIX.length), level(r.value)])) };
    });
  }

  setGlobal(value: AutonomyLevel): void {
    this.#set(GLOBAL_KEY, value);
  }

  /** null: the project follows the global default again. The limit check and the write share one transaction. */
  setProject(root: string, value: AutonomyLevel | null): void {
    const key = PROJECT_PREFIX + normalizeRoot(root);
    if (value === null) {
      this.#delete(key);
      return;
    }
    this.store.transaction(() => {
      if (this.#get(key) === undefined) {
        const n = Number((this.store.db.prepare('SELECT count(*) AS n FROM kv WHERE key >= ? AND key < ?').get(PROJECT_PREFIX, PROJECT_END) as { n: number }).n);
        if (n >= AUTONOMY_MAX_PROJECTS) throw new Error(`limite de ${AUTONOMY_MAX_PROJECTS} projetos com nível próprio atingido`);
      }
      this.#set(key, value);
    });
  }

  /** A removed project forgets its level, by canonical and lexical key (re-registering it later follows the default). */
  clearProject(root: string): void {
    this.store.transaction(() => {
      this.#delete(PROJECT_PREFIX + canonicalRoot(root));
      this.#delete(PROJECT_PREFIX + normalizeRoot(root));
    });
  }

  #get(key: string): string | undefined {
    return (this.store.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  #set(key: string, value: string): void {
    this.store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  #delete(key: string): void {
    this.store.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  }
}
