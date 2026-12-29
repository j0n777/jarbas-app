import { describe, expect, it } from 'vitest';
import { BrainSayResult, ClientMessage, RouterSettings } from '../src';

const ok = (m: unknown) => ClientMessage.safeParse(m).success;
const routines = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, phrase: `frase ${i}` }));

describe('router messages', () => {
  it('an old brain_say without routines stays valid; routines are bounded', () => {
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi' })).toBe(true);
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi', routines: routines(20) })).toBe(true);
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi', routines: routines(21) })).toBe(false);
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi', routines: [{ id: 'a', phrase: 'x'.repeat(201) }] })).toBe(false);
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi', routines: [{ id: 'A b', phrase: 'x' }] })).toBe(false);
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi', routines: [{ id: 'a', phrase: 'x', actions: [] }] })).toBe(false);
  });

  it('get/set_router_settings: ranges, strict', () => {
    expect(ok({ type: 'get_router_settings', reqId: 'r' })).toBe(true);
    expect(ok({ type: 'set_router_settings', reqId: 'r', enabled: true, threshold: 0.9, quickModel: 'x/y:free', dailyCapUsd: 0.1 })).toBe(true);
    expect(ok({ type: 'set_router_settings', reqId: 'r', quickModel: '' })).toBe(true);
    for (const bad of [{ threshold: 0.4 }, { threshold: 1 }, { dailyCapUsd: -1 }, { dailyCapUsd: 101 }, { quickModel: '--flag x' }, { enabled: 'yes' }, { apiKey: 'k' }]) {
      expect(ok({ type: 'set_router_settings', reqId: 'r', ...bad }), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('router views', () => {
  const base = { enabled: true, keySet: true, threshold: 0.9, quickModel: '', dailyCapUsd: 0.1, spentTodayUsd: 0, decisions: [] };
  it('RouterSettings is strict and carries only codes', () => {
    expect(RouterSettings.safeParse(base).success).toBe(true);
    expect(RouterSettings.safeParse({ ...base, apiKey: 'sk' }).success).toBe(false);
    const d = { tier: 'rapido', risk: 'baixo', outcome: 'quick', at: 1 };
    expect(RouterSettings.safeParse({ ...base, decisions: [d] }).success).toBe(true);
    expect(RouterSettings.safeParse({ ...base, decisions: [{ ...d, text: 'apaga tudo' }] }).success).toBe(false);
    expect(RouterSettings.safeParse({ ...base, decisions: [{ ...d, reason: 'apaga a pasta X' }] }).success).toBe(false);
    expect(RouterSettings.safeParse({ ...base, decisions: Array(21).fill(d) }).success).toBe(false);
  });

  it('BrainSayResult takes notice, routine, both absent, and null', () => {
    expect(BrainSayResult.safeParse(null).success).toBe(true);
    expect(BrainSayResult.safeParse({ notice: 'n' }).success).toBe(true);
    expect(BrainSayResult.safeParse({ routine: 'bom-dia' }).success).toBe(true);
    expect(BrainSayResult.safeParse({}).success).toBe(true);
    expect(BrainSayResult.safeParse({ routine: 'Bad Id' }).success).toBe(false);
  });
});
