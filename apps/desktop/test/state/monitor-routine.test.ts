import { RoutineInput, SKILL_ARGS_UNSAFE } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { triggerLabel } from '../../src/renderer/routines/model';
import { monitorRoutine, monitorSlug } from '../../src/renderer/routines/monitor';

describe('monitor shortcut helpers (Lote G)', () => {
  it('slugs are lower case, accent-free, hyphenated and never empty', () => {
    expect(monitorSlug('Preço do Açúcar')).toBe('preco-do-acucar');
    expect(monitorSlug('!!!')).toBe('monitor');
    expect(monitorSlug('a'.repeat(80)).length).toBeLessThanOrEqual(24);
  });
  it('the routine it builds always passes the protocol: one clean line, no quote, % or !', () => {
    const r = monitorRoutine({ id: 'rotina-3', what: 'preço "bom" 50% off!\nlinha dois', minutes: 60, projectRoot: 'c:\\m' });
    expect(RoutineInput.safeParse(r).success).toBe(true);
    const a = r.actions[0]!;
    expect(a.kind).toBe('run_skill');
    if (a.kind === 'run_skill') expect(SKILL_ARGS_UNSAFE.test(a.args ?? '')).toBe(false);
    expect(r.name.length).toBeLessThanOrEqual(60);
  });
  it('the trigger reads in words', () => {
    expect(triggerLabel({ kind: 'intervalo', minutes: 5 })).toBe('a cada 5 minutos');
    expect(triggerLabel({ kind: 'intervalo', minutes: 60 })).toBe('a cada 1 hora');
    expect(triggerLabel({ kind: 'intervalo', minutes: 180 })).toBe('a cada 3 horas');
  });
});
