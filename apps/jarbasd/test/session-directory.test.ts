import type { SessionInfo } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import type { IndexedFacts } from '../src/external-index';
import { SessionDirectory } from '../src/session-directory';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const facts = (n: number, name: string, o: Partial<IndexedFacts> = {}): IndexedFacts => ({
  provider: 'claude', externalId: uuid(n), name, title: name, cwd: `C:\\p${n}`, updatedAt: 1000 + n, bytes: 1,
  recentlyActive: false, resumable: true, file: `C:\\h\\${n}.jsonl`, ...o,
});
const session = (id: string, title: string, o: Partial<SessionInfo> = {}): SessionInfo =>
  ({ id, nodeId: 'local', kind: 'pty', preset: 'claude', projectRoot: 'C:\\p', title, role: 'worker', status: 'running', createdAt: 1, updatedAt: 5000, ...o }) as SessionInfo;

function dir(rows: IndexedFacts[], sessions: SessionInfo[] = [], owners = new Map<string, string>()) {
  return new SessionDirectory({
    manager: { list: () => sessions, get: (id) => sessions.find((s) => s.id === id), resumeStateOwners: () => owners },
    indexer: { all: () => rows, facts: (p, id) => rows.find((r) => r.provider === p && r.externalId === id) },
  });
}

describe('SessionDirectory.resolve', () => {
  it('a strong, single name resolves to the indexed session', () => {
    const r = dir([facts(1, 'Landing page — prova'), facts(2, 'E-book')]).resolve({ nome: 'landing page' });
    expect(r).toMatchObject({ kind: 'one', candidate: { kind: 'indexed', ref: `claude:${uuid(1)}` } });
  });
  it('two "Landing page" are ambiguity, most recent first; never a silent pick', () => {
    const r = dir([facts(1, 'Landing page — prova'), facts(2, 'Landing page — site')]).resolve({ nome: 'landing page' });
    expect(r.kind).toBe('many');
    expect(r.kind === 'many' && r.candidates.map((c) => c.ref)).toEqual([`claude:${uuid(2)}`, `claude:${uuid(1)}`]);
  });
  it('a light transcription error only suggests', () => {
    expect(dir([facts(1, 'Landing page — prova')]).resolve({ nome: 'landin pege' }).kind).toBe('similar');
  });
  it('an indexed session held by an open Jarbas session appears only as the open one', () => {
    const open = session('s1', 'Landing page');
    const r = dir([facts(1, 'Landing page')], [open], new Map([[uuid(1), 's1']])).resolve({ nome: 'landing page' });
    expect(r).toMatchObject({ kind: 'one', candidate: { kind: 'open', ref: 's1' } });
  });
  it('ids: provider:externalId, a Jarbas session id; anything malformed is none', () => {
    const d = dir([facts(1, 'A')], [session('s1', 'B')]);
    expect(d.resolve({ id: `claude:${uuid(1)}` })).toMatchObject({ kind: 'one', candidate: { kind: 'indexed' } });
    expect(d.resolve({ id: 's1' })).toMatchObject({ kind: 'one', candidate: { kind: 'open' } });
    for (const id of ['', '../x', 'claude:', `claude:${'a'.repeat(65)}`, 'cowork:abc', 'C:\\Windows']) expect(d.resolve({ id }).kind, id).toBe('none');
  });
  it('the alias is the name: it matches and the old tool title no longer does', () => {
    const d = dir([facts(1, 'E-book', { title: 'Corrige o login', alias: 'E-book' })]);
    expect(d.resolve({ nome: 'e-book' }).kind).toBe('one');
    expect(d.resolve({ nome: 'corrige login' }).kind).toBe('none');
  });
  it('brain sessions never match', () => {
    expect(dir([], [session('b1', 'Landing page', { role: 'brain' })]).resolve({ nome: 'landing page' }).kind).toBe('none');
  });
});

describe('SessionDirectory.known / takenNames', () => {
  it('lists only sessions not open in Jarbas, most recent first, with the true total', () => {
    const d = dir([facts(1, 'A'), facts(2, 'B'), facts(3, 'C')], [session('s1', 'B')], new Map([[uuid(2), 's1']]));
    const k = d.known(1);
    expect(k.total).toBe(2);
    expect(k.items.map((c) => c.ref)).toEqual([`claude:${uuid(3)}`]);
  });
  it('takenNames has the Jarbas titles and the indexed names', () => {
    expect(dir([facts(1, 'Do índice')], [session('s1', 'Aberta')]).takenNames().sort()).toEqual(['Aberta', 'Do índice']);
  });
});
