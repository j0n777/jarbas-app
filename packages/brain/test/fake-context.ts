import path from 'node:path';
import { normalizeRoot } from '@jarbas/core';
import type { Project, SessionInfo } from '@jarbas/protocol';
import type { BrainContext } from '../src/policy';

/** A platform-absolute project path (never created on disk: the brain path must not touch the filesystem). */
export const DISPLAY_ROOT = path.resolve('/jarbas-brain-test/Proj');
/** Canonical key as ProjectsRepo stores it. */
export const CANON_ROOT = normalizeRoot(DISPLAY_ROOT);
/** Case-preserved realpath recorded at registration (sessions are spawned there, never in the lowercased key). */
export const REAL_ROOT = DISPLAY_ROOT;

export interface FakeState {
  sessions: SessionInfo[];
  projects: Project[];
  openAsks: Set<string>;
  brainCreated: Set<string>;
  /** Sessions with a turn in flight (not idle); every other session is idle. */
  busy: Set<string>;
  clock: number;
}

export function session(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id, nodeId: 'local', kind: 'pty', preset: 'claude', projectRoot: DISPLAY_ROOT, title: `T ${id}`, role: 'worker',
    status: 'running', createdAt: 1, updatedAt: 1, ...over,
  };
}

export function fakeContext(over: Partial<FakeState> = {}): { state: FakeState; ctx: BrainContext } {
  const state: FakeState = {
    sessions: [],
    projects: [{ root: CANON_ROOT, displayRoot: DISPLAY_ROOT, realRoot: REAL_ROOT, name: 'Proj', createdAt: 1 }],
    openAsks: new Set(),
    brainCreated: new Set(),
    busy: new Set(),
    clock: 1_000_000,
    ...over,
  };
  const ctx: BrainContext = {
    sessions: () => state.sessions,
    projects: () => state.projects,
    hasOpenAsks: (id) => state.openAsks.has(id),
    createdByBrain: (id) => state.brainCreated.has(id),
    isIdle: (id) => !state.busy.has(id),
    now: () => state.clock,
  };
  return { state, ctx };
}
