import { describe, expect, it } from 'vitest';
import { TINYASR_CONTEXT, TINYASR_SCORE, tinyAsrContext, tinyAsrPlan } from '../src';

const all = () => true;

describe('tinyAsrPlan', () => {
  it('leaves CPU for the user', () => {
    expect(tinyAsrPlan(16, all)).toEqual({ threads: 4, variant: 'mt-relaxed' });
    expect(tinyAsrPlan(8, all)?.threads).toBe(4);
    expect(tinyAsrPlan(4, all)?.threads).toBe(2);
    expect(tinyAsrPlan(2, all)).toEqual({ threads: 1, variant: 'st-relaxed' });
    expect(tinyAsrPlan(1, all)?.threads).toBe(1);
  });
  it('falls back to the build the runtime accepts', () => {
    expect(tinyAsrPlan(8, (v) => !v.endsWith('relaxed'))).toEqual({ threads: 4, variant: 'mt' });
    expect(tinyAsrPlan(8, (v) => v === 'st')).toEqual({ threads: 1, variant: 'st' });
    expect(tinyAsrPlan(8, () => false)).toBeUndefined();
  });
});

describe('tinyAsrContext', () => {
  it('is the measured phrase, with session names as the lower priority description', () => {
    expect(tinyAsrContext([])).toEqual({ title: TINYASR_CONTEXT, description: '', score: TINYASR_SCORE });
    expect(tinyAsrContext(['Loja Virtual', 'Loja Virtual', 'Site']).description).toBe('Loja Virtual, Site');
  });
  it('never biases towards an answer word or a number', () => {
    expect(tinyAsrContext(['confirmo recuso sim não pode autorizo 3 três Vitrine']).description).toBe('Vitrine');
  });
});
