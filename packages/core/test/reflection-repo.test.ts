import { describe, expect, it } from 'vitest';
import { localDay, ReflectionRepo, reflectionWire, Store } from '../src/index';
import { ReflectionRecord } from '@jarbas/protocol';

const MIN = 60_000;
function repo(start = new Date(2026, 10, 23, 10, 0, 0).getTime()) {
  let t = start;
  const store = Store.open(':memory:');
  return { r: new ReflectionRepo(store, { now: () => t }), store, advance: (ms: number) => void (t += ms), set: (v: number) => void (t = v) };
}

describe('ReflectionRepo', () => {
  it('begin is unique per source_key: the second attempt returns the existing record and creates nothing', () => {
    const { r, store } = repo();
    const a = r.begin('tarefa:1:concluida', 'tarefa_concluida', 900);
    expect(a.created).toBe(true);
    expect(a.record).toMatchObject({ status: 'pendente', inChars: 900, onlyUserInput: false });
    const b = r.begin('tarefa:1:concluida', 'tarefa_concluida', 5000);
    expect(b.created).toBe(false);
    expect(b.record.id).toBe(a.record.id);
    expect(b.record.inChars).toBe(900);
    expect(store.db.prepare('SELECT count(*) AS n FROM reflections').get()).toEqual({ n: 1 });
  });

  it('finish stores the outcome; the wire record is exactly the protocol shape', () => {
    const { r } = repo();
    const { record } = r.begin('sessao:s1:fim', 'sessao_encerrada', 1000);
    const done = r.finish(record.id, 'ok', {
      title: 'Titulo',
      summary: 'Resumo',
      notePath: 'Jarbas/reflexoes/x.md',
      plan: { titulo: 'P', passos: ['a'] },
      madeMemories: 2,
      madePlan: true,
      outChars: 700,
      durationMs: 4200,
    });
    expect(done).toMatchObject({ status: 'ok', plan: { titulo: 'P', passos: ['a'] }, madeMemories: 2, madePlan: true, madeSkill: false, outChars: 700, durationMs: 4200 });
    expect(done.finishedAt).not.toBeNull();
    expect(ReflectionRecord.safeParse(reflectionWire(done)).success).toBe(true);
    expect(Object.keys(reflectionWire(done))).not.toContain('plan');
    expect(r.get(record.id)).toEqual(done);
  });

  it('counts only started calls (pendente, ok, invalida, falhou) for the day, the characters and the spacing', () => {
    const { r, advance } = repo();
    const mk = (key: string, status: Parameters<ReflectionRepo['finish']>[1] | 'pendente', chars: number) => {
      const { record } = r.begin(key, 'manual', chars);
      if (status !== 'pendente') r.finish(record.id, status);
      advance(MIN);
    };
    mk('a', 'ok', 1000);
    mk('b', 'falhou', 2000);
    mk('c', 'invalida', 3000);
    mk('d', 'ignorada', 50);
    mk('e', 'adiada_por_limite', 70);
    mk('f', 'indisponivel', 90);
    expect(r.countToday()).toBe(3);
    expect(r.charsToday()).toBe(6000);
    expect(r.running()).toBe(false);
    mk('g', 'pendente', 400);
    expect(r.running()).toBe(true);
    expect(r.countToday()).toBe(4);
    expect(r.charsToday()).toBe(6400);
  });

  it('lastCallAt is when the last call started, ignoring skipped ones', () => {
    const { r, advance } = repo();
    expect(r.lastCallAt()).toBeUndefined();
    const first = r.begin('a', 'manual', 700);
    r.finish(first.record.id, 'ok');
    const at = first.record.createdAt;
    advance(10 * MIN);
    const skipped = r.begin('b', 'manual', 10);
    r.finish(skipped.record.id, 'ignorada', { code: 'curto' });
    expect(r.lastCallAt()).toBe(at);
  });

  it('"today" is the local day: the counters reset when the day turns', () => {
    const { r, set } = repo(new Date(2026, 10, 23, 23, 50, 0).getTime());
    for (const k of ['a', 'b']) r.finish(r.begin(k, 'manual', 1000).record.id, 'ok');
    expect(r.countToday()).toBe(2);
    set(new Date(2026, 10, 24, 0, 5, 0).getTime());
    expect(r.countToday()).toBe(0);
    expect(r.charsToday()).toBe(0);
    r.finish(r.begin('c', 'manual', 500).record.id, 'ok');
    expect(r.countToday()).toBe(1);
    expect(localDay(new Date(2026, 10, 24, 0, 5, 0).getTime())).toBe('2026-11-24');
  });

  it('a record left pendente by a stopped daemon is failed at start', () => {
    const { r } = repo();
    const { record } = r.begin('a', 'manual', 700);
    expect(r.failStale()).toBe(1);
    expect(r.get(record.id)).toMatchObject({ status: 'falhou', code: 'interrompida' });
    expect(r.running()).toBe(false);
  });

  it('countByPrefix numbers a re-closed task; list is newest first and capped', () => {
    const { r } = repo();
    r.begin('tarefa:12:concluida', 'tarefa_concluida', 1);
    r.begin('tarefa:12:concluida:2', 'tarefa_concluida', 1);
    r.begin('tarefa:123:concluida', 'tarefa_concluida', 1);
    expect(r.countByPrefix('tarefa:12:concluida')).toBe(2);
    expect(r.list(2).map((x) => x.sourceKey)).toEqual(['tarefa:123:concluida', 'tarefa:12:concluida:2']);
  });
});
