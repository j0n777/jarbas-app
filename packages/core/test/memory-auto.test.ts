import type { MemoryCategory } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { AUTO_UNDO_WINDOW_MS, MemoryError, MemoryRepo, type ProposalInput, Store } from '../src/index';

const T0 = 1_000_000;
function repo() {
  let t = T0;
  const store = Store.open(':memory:');
  const r = new MemoryRepo(store, { now: () => t });
  return { r, store, advance: (ms: number) => void (t += ms) };
}
const add = (texto: string, categoria: MemoryCategory = 'preferencia'): ProposalInput => ({ tipo: 'adicionar', categoria, texto });
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof MemoryError) return err.code;
    throw err;
  }
  return 'no error';
};
/** The whole memories table, for a before/after comparison (everything the undo must restore). */
const table = (store: Store) => store.db.prepare('SELECT * FROM memories ORDER BY id').all();
const propose = (r: MemoryRepo, ops: ProposalInput[]) => r.propose({ operations: ops, reason: 'motivo', conversationId: null });

describe('MemoryRepo: automatic resolve and undo', () => {
  it('resolve by "user" is unchanged: the memory is not marked auto and the proposal cannot be undone', () => {
    const { r, store } = repo();
    const p = propose(r, [add('Gosta de café.')]);
    r.resolve(p.id, true);
    expect(store.db.prepare('SELECT auto, proposal_id AS pid FROM memories').all()).toEqual([{ auto: 0, pid: p.id }]);
    expect(code(() => r.undoAuto(p.id))).toBe('not_auto');
  });

  it('adicionar: goes in as auto and the undo removes it, restoring the table exactly', () => {
    const { r, store } = repo();
    r.add({ category: 'fato', text: 'Mora em Porto Alegre.' });
    const before = table(store);
    const p = propose(r, [add('Prefere respostas curtas.')]);
    r.resolve(p.id, true, 'auto');
    expect(store.db.prepare('SELECT count(*) AS n FROM memories WHERE auto = 1').get()).toEqual({ n: 1 });
    expect(r.getProposal(p.id)!.status).toBe('aprovada');
    r.undoAuto(p.id);
    expect(table(store)).toEqual(before);
    expect(code(() => r.undoAuto(p.id))).toBe('already_undone');
  });

  it('substituir: the old memory is active again, the new one is gone, the table is as before', () => {
    const { r, store } = repo();
    const old = r.add({ category: 'preferencia', text: 'Prefere respostas longas.' }).memory;
    const before = table(store);
    const p = propose(r, [{ tipo: 'substituir', id: old.id, texto: 'Prefere respostas curtas.' }]);
    r.resolve(p.id, true, 'auto');
    expect(r.get(old.id)!.status).toBe('substituida');
    expect(r.active().map((m) => m.text)).toEqual(['Prefere respostas curtas.']);
    r.undoAuto(p.id);
    expect(table(store)).toEqual(before);
  });

  it('substituir with the same text in another category still undoes (the unique active hash)', () => {
    const { r, store } = repo();
    const old = r.add({ category: 'fato', text: 'Usa Obsidian.' }).memory;
    const before = table(store);
    const p = propose(r, [{ tipo: 'substituir', id: old.id, texto: 'Usa Obsidian.', categoria: 'preferencia' }]);
    r.resolve(p.id, true, 'auto');
    r.undoAuto(p.id);
    expect(table(store)).toEqual(before);
  });

  it('remover: the memory is only hidden while the undo is possible, and comes back with the undo', () => {
    const { r, store } = repo();
    const old = r.add({ category: 'projeto', text: 'Jarbas é o projeto principal.' }).memory;
    const before = table(store);
    const p = propose(r, [{ tipo: 'remover', id: old.id }]);
    r.resolve(p.id, true, 'auto');
    expect(r.active()).toEqual([]);
    expect(r.get(old.id)!.status).toBe('substituida');
    r.undoAuto(p.id);
    expect(table(store)).toEqual(before);
  });

  it('a mixed proposal (add + replace + remove) is undone as a whole', () => {
    const { r, store } = repo();
    const a = r.add({ category: 'preferencia', text: 'Prefere tema escuro.' }).memory;
    const b = r.add({ category: 'fato', text: 'Usa Windows.' }).memory;
    const before = table(store);
    const p = propose(r, [add('Prefere português.'), { tipo: 'substituir', id: a.id, texto: 'Prefere tema claro.' }, { tipo: 'remover', id: b.id }]);
    r.resolve(p.id, true, 'auto');
    r.undoAuto(p.id);
    expect(table(store)).toEqual(before);
  });

  it('refuses to undo when the user changed what the proposal made ("já foi alterada")', () => {
    const { r, store } = repo();
    const p = propose(r, [add('Prefere respostas curtas.')]);
    r.resolve(p.id, true, 'auto');
    const mine = r.active()[0]!;
    r.update(mine.id, { text: 'Prefere respostas bem curtas.' });
    const snapshot = table(store);
    expect(code(() => r.undoAuto(p.id))).toBe('undo_changed');
    expect(table(store)).toEqual(snapshot);
    // deleting it is also a change
    const q = propose(r, [add('Gosta de jazz.')]);
    r.resolve(q.id, true, 'auto');
    r.delete(r.active().find((m) => m.text === 'Gosta de jazz.')!.id);
    expect(code(() => r.undoAuto(q.id))).toBe('undo_changed');
  });

  it('an undo that cannot revive (the same text was added since) leaves everything as it was', () => {
    const { r, store } = repo();
    const old = r.add({ category: 'projeto', text: 'Projeto Alfa em andamento.' }).memory;
    const p = propose(r, [{ tipo: 'remover', id: old.id }]);
    r.resolve(p.id, true, 'auto');
    r.add({ category: 'projeto', text: 'Projeto Alfa em andamento.' });
    const snapshot = table(store);
    expect(code(() => r.undoAuto(p.id))).toBe('undo_changed');
    expect(table(store)).toEqual(snapshot);
  });

  it('a manual proposal, an unknown one and a pending one cannot be undone', () => {
    const { r } = repo();
    const p = propose(r, [add('Gosta de chá.')]);
    expect(code(() => r.undoAuto(p.id))).toBe('not_auto');
    expect(code(() => r.undoAuto(999))).toBe('unknown_proposal');
  });

  it('the undo window ends: undo refused, and a hidden removal is deleted for real', () => {
    const { r, store, advance } = repo();
    const old = r.add({ category: 'fato', text: 'Tem um gato.' }).memory;
    const p = propose(r, [{ tipo: 'remover', id: old.id }]);
    r.resolve(p.id, true, 'auto');
    advance(AUTO_UNDO_WINDOW_MS + 1);
    expect(r.finalizeAutoRemovals()).toBe(1);
    expect(store.db.prepare('SELECT count(*) AS n FROM memories').get()).toEqual({ n: 0 });
    expect(code(() => r.undoAuto(p.id))).toBe('undo_expired');
    const q = propose(r, [add('Gosta de samba.')]);
    r.resolve(q.id, true, 'auto');
    advance(AUTO_UNDO_WINDOW_MS + 1);
    expect(code(() => r.undoAuto(q.id))).toBe('undo_expired');
  });

  it('an undo scrubs the undone text from the stored proposal', () => {
    const { r, store } = repo();
    const p = propose(r, [add('Frase única para sumir.')]);
    r.resolve(p.id, true, 'auto');
    r.undoAuto(p.id);
    expect(JSON.stringify(store.db.prepare('SELECT operations, reason FROM memory_proposals').all())).not.toContain('Frase única');
  });

  it('records who proposed: origin brain by default, reflection when told', () => {
    const { r, store } = repo();
    propose(r, [add('Uma.')]);
    r.propose({ operations: [add('Duas.')], reason: 'm', conversationId: null, origin: 'reflection' });
    expect(store.db.prepare('SELECT origin FROM memory_proposals ORDER BY id').all()).toEqual([{ origin: 'brain' }, { origin: 'reflection' }]);
  });
});
