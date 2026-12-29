import type { MemoryCategory } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { DISCARD_TTL_MS, MAX_DISCARDS, MemoryError, MemoryRepo, type ProposalInput, Store } from '../src/index';

const T0 = 1_000_000;
function repo() {
  let t = T0;
  const store = Store.open(':memory:');
  const r = new MemoryRepo(store, { now: () => t });
  return { r, store, advance: (ms: number) => void (t += ms) };
}
const add = (texto: string, categoria: MemoryCategory = 'preferencia'): ProposalInput => ({ tipo: 'adicionar', categoria, texto });
const propose = (r: MemoryRepo, ops: ProposalInput[]) => r.propose({ operations: ops, reason: 'motivo', conversationId: null });

describe('MemoryRepo: discarded proposals (the grounding check said no)', () => {
  it('discard refuses the proposal, keeps it with its code and never touches the memories', () => {
    const { r } = repo();
    const p = propose(r, [add('Odeia café.')]);
    const d = r.discard(p.id, 'nao_apoiada', 'brain');
    expect(d).toMatchObject({ code: 'nao_apoiada', origin: 'brain', restoredAt: null });
    expect(d.operations).toEqual([{ tipo: 'adicionar', categoria: 'preferencia', texto: 'Odeia café.' }]);
    expect(r.getProposal(p.id)?.status).toBe('recusada');
    expect(r.active()).toEqual([]);
    expect(r.pending()).toEqual([]);
    expect(r.discards().map((x) => x.id)).toEqual([d.id]);
  });

  it('only a pending proposal can be discarded', () => {
    const { r } = repo();
    const p = propose(r, [add('Odeia café.')]);
    r.resolve(p.id, true);
    expect(() => r.discard(p.id, 'incerta')).toThrow(MemoryError);
  });

  it('restore: the discarded operations go in through the normal rules, once', () => {
    const { r } = repo();
    const d = r.discard(propose(r, [add('Prefere tema escuro.')]).id, 'incerta');
    const res = r.restoreDiscard(d.id);
    expect(res.proposal.status).toBe('aprovada');
    expect(r.active().map((m) => m.text)).toEqual(['Prefere tema escuro.']);
    expect(r.discards()[0]?.restoredAt).not.toBeNull();
    expect(() => r.restoreDiscard(d.id)).toThrow(/já foi restaurado/);
  });

  it('restore of a duplicate or a stale target is refused with a MemoryError', () => {
    const { r } = repo();
    const d = r.discard(propose(r, [add('Prefere tema escuro.')]).id, 'incerta');
    r.add({ category: 'preferencia', text: 'Prefere tema escuro.' });
    expect(() => r.restoreDiscard(d.id)).toThrow(MemoryError);
  });

  it('the list is capped, and old entries expire', () => {
    const { r, advance } = repo();
    for (let i = 0; i < MAX_DISCARDS + 5; i++) r.discard(propose(r, [add(`Preferência número ${i}.`)]).id, 'incerta');
    expect(r.discards()).toHaveLength(MAX_DISCARDS);
    advance(DISCARD_TTL_MS + 1);
    expect(r.discards()).toEqual([]);
  });

  it('deleting a memory also removes the discarded entries that mention it', () => {
    const { r, store } = repo();
    const m = r.add({ category: 'fato', text: 'Usa Windows 10.' }).memory;
    const d = r.discard(propose(r, [{ tipo: 'substituir', id: m.id, texto: 'Usa Linux.' }]).id, 'nao_apoiada');
    const other = r.discard(propose(r, [add('Outra coisa.')]).id, 'nao_apoiada');
    r.delete(m.id);
    expect(r.discards().map((x) => x.id)).toEqual([other.id]);
    expect(JSON.stringify(store.db.prepare('SELECT * FROM memory_discards').all())).not.toContain('Windows');
    expect(d.id).not.toBe(other.id);
  });
});

describe('MemoryRepo.isUserWritten', () => {
  it('true for what the user typed or edited, false for what came in through a proposal', () => {
    const { r } = repo();
    const typed = r.add({ category: 'fato', text: 'Usa Windows dez.' }).memory;
    const p = propose(r, [add('Prefere tema escuro.')]);
    r.resolve(p.id, true, 'auto');
    const viaProposal = r.active().find((m) => m.text === 'Prefere tema escuro.')!;
    expect(r.isUserWritten(typed.id)).toBe(true);
    expect(r.isUserWritten(viaProposal.id)).toBe(false);
    const edited = r.update(viaProposal.id, { text: 'Prefere tema claro.' }).memory;
    expect(r.isUserWritten(edited.id)).toBe(true);
    expect(r.isUserWritten(9999)).toBe(false);
  });
});

describe('MemoryRepo.isUserWritten: what the user approved or restored is his', () => {
  it('a memory he approved by click, one he restored from Descartadas and one he edited are protected; an automatic one is not', () => {
    const { r } = repo();
    const clicked = propose(r, [add('Prefere tema escuro.')]);
    r.resolve(clicked.id, true, 'user');
    const auto = propose(r, [add('Usa teclado mecânico.')]);
    r.resolve(auto.id, true, 'auto');
    const discarded = r.discard(propose(r, [add('Odeia café.')]).id, 'incerta');
    r.restoreDiscard(discarded.id);
    const byText = (t: string) => r.active().find((m) => m.text === t)!;
    expect(r.isUserWritten(byText('Prefere tema escuro.').id)).toBe(true);
    expect(r.isUserWritten(byText('Odeia café.').id)).toBe(true);
    expect(r.isUserWritten(byText('Usa teclado mecânico.').id)).toBe(false);
  });
});
