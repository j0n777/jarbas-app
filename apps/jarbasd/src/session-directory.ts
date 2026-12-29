import { matchSessionName, type SessionManager } from '@jarbas/core';
import { type SessionInfo, TERMINAL_STATUSES } from '@jarbas/protocol';
import type { ExternalIndexer, IndexedFacts } from './external-index';

/*
 * Item 0 §3 — resolves what the user (or the brain on their behalf) calls a session — a name or an id — into a session
 * Jarbas has open or one the index knows. The resolution happens HERE, in the daemon: the model never supplies a path or
 * a folder, and a name that fits more than one session never picks silently.
 */
export type DirectoryCandidate =
  | { kind: 'indexed'; ref: string; facts: IndexedFacts; openSessionId?: string }
  | { kind: 'open'; ref: string; session: SessionInfo };

export type Resolution =
  | { kind: 'one'; candidate: DirectoryCandidate }
  | { kind: 'many' | 'similar'; candidates: DirectoryCandidate[] }
  | { kind: 'none' };

export interface SessionDirectoryOptions {
  manager: Pick<SessionManager, 'list' | 'get'> & { resumeStateOwners(): Map<string, string> };
  indexer: Pick<ExternalIndexer, 'all' | 'facts'>;
  /** How many indexed sessions the name lookup considers (default 5000, the most recent). */
  limit?: number;
}

const EXTERNAL_REF = /^(claude|codex|opencode):([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

export class SessionDirectory {
  constructor(private readonly o: SessionDirectoryOptions) {}

  #limit(): number {
    return this.o.limit ?? 5000;
  }

  #openWorkers(): SessionInfo[] {
    return this.o.manager.list().filter((s) => s.role === 'worker' && !TERMINAL_STATUSES.includes(s.status));
  }

  /** The pool of candidates, most recently updated first; an indexed session held by an open Jarbas session shows as that one. */
  #pool(): { name: string; updatedAt: number; candidate: DirectoryCandidate }[] {
    const owners = this.o.manager.resumeStateOwners();
    const pool: { name: string; updatedAt: number; candidate: DirectoryCandidate }[] = [];
    for (const s of this.#openWorkers()) pool.push({ name: s.title, updatedAt: s.updatedAt, candidate: { kind: 'open', ref: s.id, session: s } });
    for (const f of this.o.indexer.all(this.#limit())) {
      if (owners.has(f.externalId)) continue;
      pool.push({ name: f.name, updatedAt: f.updatedAt, candidate: { kind: 'indexed', ref: `${f.provider}:${f.externalId}`, facts: f } });
    }
    return pool.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  resolve(q: { nome?: string; id?: string }): Resolution {
    if (q.id !== undefined) return this.#byId(q.id);
    if (q.nome === undefined) return { kind: 'none' };
    const pool = this.#pool();
    const m = matchSessionName(q.nome, pool.map((p) => ({ name: p.name, item: p.candidate })));
    if (m.kind === 'one') return { kind: 'one', candidate: m.item };
    if (m.kind === 'many' || m.kind === 'similar') return { kind: m.kind, candidates: m.items };
    return { kind: 'none' };
  }

  #byId(id: string): Resolution {
    const ext = EXTERNAL_REF.exec(id);
    if (ext) {
      const facts = this.o.indexer.facts(ext[1] as IndexedFacts['provider'], ext[2]!);
      if (!facts) return { kind: 'none' };
      const owner = this.o.manager.resumeStateOwners().get(facts.externalId);
      const held = owner !== undefined ? this.o.manager.get(owner) : undefined;
      if (held) return { kind: 'one', candidate: { kind: 'open', ref: held.id, session: held } };
      return { kind: 'one', candidate: { kind: 'indexed', ref: id, facts } };
    }
    if (id === '' || id.length > 200) return { kind: 'none' };
    const s = this.o.manager.get(id);
    return s && s.role === 'worker' ? { kind: 'one', candidate: { kind: 'open', ref: s.id, session: s } } : { kind: 'none' };
  }

  /** The indexed sessions not open in Jarbas, most recent first (`items` limited, `total` true). */
  known(limit: number): { items: DirectoryCandidate[]; total: number } {
    const owners = this.o.manager.resumeStateOwners();
    const all = this.o.indexer
      .all(this.#limit())
      .filter((f) => !owners.has(f.externalId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return { items: all.slice(0, limit).map((f) => ({ kind: 'indexed' as const, ref: `${f.provider}:${f.externalId}`, facts: f })), total: all.length };
  }

  /** Every name in use (Jarbas sessions and indexed sessions): a new automatic name is unique against these. */
  takenNames(): string[] {
    return [...this.o.manager.list().map((s) => s.title), ...this.o.indexer.all(this.#limit()).map((f) => f.name)];
  }
}
