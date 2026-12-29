import path from 'node:path';
import type { AutonomyLevel } from '@jarbas/protocol';
import { vi } from 'vitest';
import { type BrainContext, type BrainExternalPort, BrainPolicy, type ExternalFacts, type KnownSession, type ResolvedSession, type ToolDeps, TurnTaint } from '../../src/index';
import { DISPLAY_ROOT, fakeContext, session } from '../fake-context';

export const NOW = 1_000_000_000;
export const ID = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
export const NEW_FOLDER = path.resolve('/jarbas-brain-test/Landing');
export const k = (o: Partial<KnownSession> = {}): KnownSession => ({
  ref: `claude:${ID}`, provider: 'claude', externalId: ID, name: 'Landing page — prova', cwd: DISPLAY_ROOT, updatedAt: NOW - 3_600_000, recentlyActive: false, resumable: true, ...o,
});
export const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('');

export function setup(o: { known?: KnownSession; level?: AutonomyLevel; resolved?: ResolvedSession; facts?: Partial<ExternalFacts> | null } = {}) {
  const { ctx: base, state } = fakeContext({ clock: NOW });
  const known = o.known ?? k();
  const factsFor = (): ExternalFacts | undefined =>
    o.facts === null ? undefined : { provider: known.provider, name: known.name, ...(known.cwd !== undefined ? { cwd: known.cwd } : {}), recentlyActive: known.recentlyActive, resumable: known.resumable, ...(known.reason ? { reason: known.reason } : {}), ...(known.openSessionId ? { openSessionId: known.openSessionId } : {}), ...o.facts };
  const ctx: BrainContext = { ...base, externalFacts: vi.fn(factsFor), ...(o.level ? { autonomy: () => o.level!, sessionAutonomy: () => o.level! } : {}) };
  const external: BrainExternalPort = {
    known: vi.fn(() => ({ items: [], total: 0 })),
    resolve: vi.fn(() => o.resolved ?? { kind: 'one' as const, candidate: { kind: 'indexed' as const, ...known } }),
    resume: vi.fn(async () => session('r1', { title: known.name })),
    rename: vi.fn(),
  };
  let n = 0;
  const turn = new TurnTaint();
  const deps: ToolDeps = {
    policy: new BrainPolicy(ctx),
    manager: { list: () => state.sessions, readSession: vi.fn(), spawn: vi.fn(), send: vi.fn(), stop: vi.fn() } as unknown as ToolDeps['manager'],
    notify: vi.fn(), requestConfirmation: vi.fn(async () => true), onGrant: vi.fn(), nonce: () => `N${++n}`, turn, external,
  };
  return { deps, state, turn, external };
}
