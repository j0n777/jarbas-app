import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { ProjectRulesSchema } from '@jarbas/protocol';
import { DEFAULT_RULES, type LearnedRule, type ProjectRules, type StoredRules } from '../permission-gate';
import type { Store } from './store';

// Rules live in Jarbas' own database, never inside the project, so a session cannot grant itself permissions.
export function normalizeRoot(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const MAX_LEARNED = 200;

export class RulesRepo {
  /** `onInvalid` hears a stored value that failed validation, by code only (never the value or the project path). */
  constructor(
    private readonly store: Store,
    private readonly onInvalid?: (code: 'rules_invalid') => void,
  ) {}

  get(projectRoot: string): StoredRules {
    const row = this.store.db.prepare('SELECT value FROM kv WHERE key = ?').get(`rules:${normalizeRoot(projectRoot)}`) as
      | { value: string }
      | undefined;
    if (row) {
      // a stored value that does not parse or validate (corrupt database, hand edit) means no rules: the gate then asks
      try {
        const parsed = ProjectRulesSchema.safeParse(JSON.parse(row.value));
        if (parsed.success) return { allowCommands: parsed.data.allowCommands, learned: parsed.data.learned };
      } catch {
        // not JSON: handled like any other invalid value
      }
      try {
        this.onInvalid?.('rules_invalid');
      } catch {
        // reporting must never break the permission gate
      }
    }
    return { allowCommands: [...DEFAULT_RULES.allowCommands], learned: [...DEFAULT_RULES.learned] };
  }

  set(projectRoot: string, rules: ProjectRules): void {
    this.store.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(`rules:${normalizeRoot(projectRoot)}`, JSON.stringify(rules));
  }

  /** Saves a learned rule (at most MAX_LEARNED per project). The same kind and value returns the rule already there. */
  addLearned(projectRoot: string, r: Omit<LearnedRule, 'id' | 'createdAt'>): LearnedRule {
    const rules = this.get(projectRoot);
    const existing = rules.learned.find((l) => l.kind === r.kind && l.value === r.value);
    if (existing) return existing;
    if (rules.learned.length >= MAX_LEARNED) throw new Error('too many learned rules for this project');
    const rule: LearnedRule = { ...r, id: randomBytes(8).toString('hex'), createdAt: Date.now() };
    this.set(projectRoot, { ...rules, learned: [...rules.learned, rule] });
    return rule;
  }

  removeLearned(projectRoot: string, id: string): LearnedRule | undefined {
    const rules = this.get(projectRoot);
    const found = rules.learned.find((l) => l.id === id);
    if (!found) return undefined;
    this.set(projectRoot, { ...rules, learned: rules.learned.filter((l) => l.id !== id) });
    return found;
  }
}
