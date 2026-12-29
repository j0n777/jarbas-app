import { JARVIS_ROUTINE, type Routine, type RoutinesState } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import { JARVIS_LIST_FULL, JARVIS_PHRASE, jarvisPlan, jarvisProblem, sendJarvisPlan } from '../../src/renderer/routines/jarvis';
import { ROUTINE_PROBLEM_LABEL, actionLabel } from '../../src/renderer/routines/model';

const bomDia: Routine = { id: 'bom-dia-jarbas', name: 'Bom dia, Jarbas', enabled: false, trigger: { kind: 'phrase', text: 'bom dia Jarbas' }, actions: [{ kind: 'briefing' }] };
const tresPalmas: Routine = { id: 'tres-palmas', name: 'Três palmas', enabled: false, trigger: { kind: 'claps3' }, actions: [{ kind: 'speak', text: 'Pois não.' }, { kind: 'briefing' }] };
const st = (...routines: Routine[]): RoutinesState => ({ routines });
const many = (n: number): Routine[] => Array.from({ length: n }, (_, i) => ({ ...bomDia, id: `r-${i}`, trigger: { kind: 'daily' as const, hour: 9, minute: i } }));

describe('jarvisPlan', () => {
  it('an existing modo-jarvis keeps its content and only `enabled` changes; what main writes is stripped', () => {
    const mine: Routine = { ...JARVIS_ROUTINE, name: 'Meu Jarvis', enabled: false, trigger: { kind: 'daily', hour: 7, minute: 30 }, actions: [{ kind: 'greet' }], lastRunAt: 5, nextRunAt: 9, runs: { day: '2026-12-16', n: 1 } };
    expect(jarvisPlan(st(mine, tresPalmas), true)).toEqual({ routine: { id: 'modo-jarvis', name: 'Meu Jarvis', enabled: true, trigger: { kind: 'daily', hour: 7, minute: 30 }, actions: [{ kind: 'greet' }] } });
    expect(jarvisPlan(st({ ...mine, enabled: true }), false).routine.enabled).toBe(false);
    expect(jarvisPlan(st(mine), false).deleteId).toBeUndefined();
  });

  it('none exists and the claps are free: JARVIS_ROUTINE with the asked switch, no delete', () => {
    expect(jarvisPlan(st(bomDia), false)).toEqual({ routine: { ...JARVIS_ROUTINE, enabled: false } });
    expect(jarvisPlan(st(), true)).toEqual({ routine: { ...JARVIS_ROUTINE, enabled: true } });
  });

  it('the untouched disabled "tres-palmas" sample is replaced (delete it, then three claps)', () => {
    expect(jarvisPlan(st(bomDia, tresPalmas), true)).toEqual({ deleteId: 'tres-palmas', routine: { ...JARVIS_ROUTINE, enabled: true } });
  });

  it('a touched sample (enabled, edited, or already run) is never deleted: the phrase is used instead', () => {
    const phrase = { kind: 'phrase', text: JARVIS_PHRASE } as const;
    for (const touched of [{ ...tresPalmas, enabled: true }, { ...tresPalmas, name: 'Palmas' }, { ...tresPalmas, actions: [{ kind: 'briefing' }] }, { ...tresPalmas, lastRunAt: 1 }] as Routine[]) {
      expect(jarvisPlan(st(touched), true)).toEqual({ routine: { ...JARVIS_ROUTINE, enabled: true, trigger: phrase } });
    }
  });

  it('any other routine on three claps is never deleted either', () => {
    const other: Routine = { ...tresPalmas, id: 'minhas-palmas' };
    const plan = jarvisPlan(st(other), false);
    expect(plan.deleteId).toBeUndefined();
    expect(plan.routine.trigger).toEqual({ kind: 'phrase', text: 'modo jarvis' });
  });
});

describe('jarvisProblem / sendJarvisPlan', () => {
  it('a full list (20) without a delete is a problem; with the sample to delete it fits; an existing one always fits', () => {
    expect(jarvisProblem(st(...many(20)), jarvisPlan(st(...many(20)), false))).toBe(JARVIS_LIST_FULL);
    const withSample = st(tresPalmas, ...many(19));
    const plan = jarvisPlan(withSample, false);
    expect(plan.deleteId).toBe('tres-palmas');
    expect(jarvisProblem(withSample, plan)).toBeUndefined();
    const withOwn = st({ ...JARVIS_ROUTINE }, ...many(19));
    expect(jarvisProblem(withOwn, jarvisPlan(withOwn, true))).toBeUndefined();
  });

  it('the phrase already taken is reported with the list label', () => {
    const taken: Routine = { ...bomDia, id: 'x', trigger: { kind: 'phrase', text: 'Modo Jarvis!' } };
    const s = st({ ...tresPalmas, enabled: true }, taken);
    expect(jarvisProblem(s, jarvisPlan(s, true))).toBe(ROUTINE_PROBLEM_LABEL.phrase_duplicate);
  });

  it('sends the delete first, then the routine', () => {
    const calls: string[] = [];
    sendJarvisPlan({ set: (r) => calls.push(`set:${r.id}`), delete: (id) => calls.push(`delete:${id}`) }, jarvisPlan(st(tresPalmas), true));
    expect(calls).toEqual(['delete:tres-palmas', 'set:modo-jarvis']);
    const set = vi.fn();
    const del = vi.fn();
    sendJarvisPlan({ set, delete: del }, jarvisPlan(st(), true));
    expect(del).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledTimes(1);
  });
});

describe('labels of the Modo Jarvis actions', () => {
  const ctx = { projectName: () => undefined, taskTitle: () => undefined };
  it('says Back in Black only for the Jarvis track, the id otherwise; hosts for sites; sources and count for news', () => {
    expect(actionLabel({ kind: 'music', track: '08mG3Y1vljYA6bvDt4Wqkj', seconds: 15 }, ctx)).toBe('tocar Back in Black no Spotify por 15 s');
    expect(actionLabel({ kind: 'music', track: 'aaaaaaaaaaaaaaaaaaaaaa', seconds: 10 }, ctx)).toBe('tocar aaaaaaaaaaaaaaaaaaaaaa no Spotify por 10 s');
    expect(actionLabel({ kind: 'greet' }, ctx)).toBe('cumprimentar pelo nome');
    expect(actionLabel({ kind: 'open_sites', urls: ['https://endtimes.live/', 'https://gasnow.tools/x'] }, ctx)).toBe('abrir endtimes.live, gasnow.tools');
    expect(actionLabel({ kind: 'news', sources: ['jornal_bitcoin', 'gasnow'], items: 2 }, ctx)).toBe('ler notícias e mercado (Jornal Bitcoin, GasNow (Bitcoin e medo e ganância); 2 itens de cada)');
  });
});
