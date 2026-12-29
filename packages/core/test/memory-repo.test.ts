import { describe, expect, it } from 'vitest';
import { MemoryError, MemoryRepo, Store } from '../src/index';

function repo() {
  let t = 1000;
  const r = new MemoryRepo(Store.open(':memory:'), { now: () => t });
  return { r, advance: (ms: number) => void (t += ms) };
}
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof MemoryError) return `${err.code}: ${err.message}`;
    throw err;
  }
  return 'no error';
};

describe('MemoryRepo — the user writing directly', () => {
  it('adds a cleaned active memory; usage counts characters', () => {
    const { r } = repo();
    const { memory, warnings } = r.add({ category: 'preferencia', text: '  Prefere respostas curtas. ' });
    expect(memory).toMatchObject({ category: 'preferencia', text: 'Prefere respostas curtas.', status: 'ativa', createdAt: 1000, approvedAt: 1000, sourceConversationId: null });
    expect(warnings).toEqual([]);
    expect(r.usage()).toEqual({ chars: 25, maxChars: 20000, count: 1, maxCount: 100 });
  });

  it('refuses multiline, empty and over-200 texts with PT-BR reasons', () => {
    const { r } = repo();
    expect(code(() => r.add({ category: 'fato', text: 'a\nb' }))).toBe('invalid_text: a memória deve ter uma linha só');
    expect(code(() => r.add({ category: 'fato', text: ' ' }))).toBe('invalid_text: texto vazio');
    expect(code(() => r.add({ category: 'fato', text: 'x'.repeat(201) }))).toBe('invalid_text: a memória tem 201 caracteres (máximo 200)');
    expect(r.active()).toEqual([]);
  });

  it('deduplicates ignoring case, accents and spacing', () => {
    const { r } = repo();
    const { memory } = r.add({ category: 'fato', text: 'Gosta de café.' });
    expect(code(() => r.add({ category: 'pessoa', text: 'gosta  de CAFE.' }))).toBe(`duplicate: já existe como #${memory.id}`);
  });

  it('warns (never blocks) when the user writes something the scan flags', () => {
    const { r } = repo();
    const { memory, warnings } = r.add({ category: 'projeto', text: 'Docs em https://x.dev' });
    expect(memory.status).toBe('ativa');
    expect(warnings).toEqual(['contém link ou caminho de rede: o Jarbas vai ver esta memória como BLOQUEADA']);
  });

  it('editing supersedes: the old one stays as history, linked to the new one', () => {
    const { r, advance } = repo();
    const old = r.add({ category: 'fato', text: 'Usa Windows 10.' }).memory;
    advance(50);
    const { memory } = r.update(old.id, { text: 'Usa Windows 11.' });
    expect(memory).toMatchObject({ text: 'Usa Windows 11.', category: 'fato', status: 'ativa' });
    expect(r.active().map((m) => m.text)).toEqual(['Usa Windows 11.']);
    expect(r.list({ includeSuperseded: true }).find((m) => m.id === old.id)).toMatchObject({ status: 'substituida', supersededBy: memory.id, supersededAt: 1050 });
    // the category alone may change (same text)
    const recat = r.update(memory.id, { text: 'Usa Windows 11.', category: 'projeto' }).memory;
    expect(recat).toMatchObject({ category: 'projeto', text: 'Usa Windows 11.' });
    expect(code(() => r.update(old.id, { text: 'x' }))).toBe(`unknown_memory: a memória #${old.id} não existe ou não está ativa`);
  });

  it('deleting removes the memory and its whole history chain for real', () => {
    const { r } = repo();
    const a = r.add({ category: 'fato', text: 'v1' }).memory;
    const b = r.update(a.id, { text: 'v2' }).memory;
    const c = r.update(b.id, { text: 'v3' }).memory;
    const keep = r.add({ category: 'fato', text: 'outra' }).memory;
    expect(r.delete(c.id)).toEqual({ removed: 3, expired: [] });
    expect(r.list({ includeSuperseded: true }).map((m) => m.id)).toEqual([keep.id]);
    expect(code(() => r.delete(c.id))).toMatch(/^unknown_memory/);
  });

  it('refuses the 101st active memory and returns the current list with the hint', () => {
    const { r } = repo();
    for (let i = 0; i < 100; i++) r.add({ category: 'fato', text: `memória número ${i}` });
    let err: unknown;
    try {
      r.add({ category: 'fato', text: 'uma a mais' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MemoryError);
    expect((err as MemoryError).code).toBe('over_limit');
    expect((err as MemoryError).message).toContain('proponha substituir ou remover junto');
    expect((err as MemoryError).current).toHaveLength(100);
  });

  it('searches active memories ignoring accents; superseded ones are not found', () => {
    const { r } = repo();
    const a = r.add({ category: 'fato', text: 'Viaja de avião às sextas.' }).memory;
    expect(r.search('aviao').map((m) => m.id)).toEqual([a.id]);
    r.update(a.id, { text: 'Viaja de carro às sextas.' });
    expect(r.search('aviao')).toEqual([]);
    expect(r.search('"')).toEqual([]);
  });

  it('replacing a memory at 100 active succeeds (the final state still fits)', () => {
    const { r } = repo();
    const first = r.add({ category: 'fato', text: 'memória número 0' }).memory;
    for (let i = 1; i < 100; i++) r.add({ category: 'fato', text: `memória número ${i}` });
    const { memory } = r.update(first.id, { text: 'substituta' });
    expect(r.active()).toHaveLength(100);
    expect(r.get(first.id)?.status).toBe('substituida');
    expect(memory.status).toBe('ativa');
  });

  it('accepts exactly 20 000 characters in total (100 x 200); the character cap cannot be exceeded within 100 memories', () => {
    const { r } = repo();
    for (let i = 0; i < 100; i++) r.add({ category: 'fato', text: `${String(i).padStart(3, '0')}${'x'.repeat(197)}` });
    expect(r.usage()).toEqual({ chars: 20000, maxChars: 20000, count: 100, maxCount: 100 });
    expect(code(() => r.add({ category: 'fato', text: 'y' }))).toMatch(/^over_limit/);
  });

  it('deleting also drops the search index rows of the whole chain', () => {
    const { r } = repo();
    const a = r.add({ category: 'fato', text: 'Viaja de avião.' }).memory;
    r.update(a.id, { text: 'Viaja de trem.' });
    const b = r.active()[0]!;
    r.delete(b.id);
    expect(r.search('avião')).toEqual([]);
    expect(r.search('trem')).toEqual([]);
    const fts = (r as unknown as { db: { prepare(q: string): { get(): { n: number } } } }).db.prepare('SELECT count(*) AS n FROM memories_fts').get();
    expect(fts.n).toBe(0);
  });
});
