import { describe, expect, it } from 'vitest';
import { lastDailyBoundary, parseDateBound } from '../src/index';

const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

describe('lastDailyBoundary', () => {
  it('is today 04:00 from 04:00 on, else yesterday 04:00', () => {
    expect(lastDailyBoundary(local(2026, 10, 3, 3, 59))).toBe(local(2026, 10, 2, 4));
    expect(lastDailyBoundary(local(2026, 10, 3, 4, 0))).toBe(local(2026, 10, 3, 4));
    expect(lastDailyBoundary(local(2026, 10, 3, 23, 30))).toBe(local(2026, 10, 3, 4));
  });
});

describe('parseDateBound', () => {
  const now = local(2026, 10, 3, 15, 30);
  it('hoje / ontem cover whole local days', () => {
    expect(parseDateBound('hoje', 'since', now)).toBe(local(2026, 10, 3));
    expect(parseDateBound('hoje', 'until', now)).toBe(local(2026, 10, 4));
    expect(parseDateBound('Ontem', 'since', now)).toBe(local(2026, 10, 2));
    expect(parseDateBound('ontem', 'until', now)).toBe(local(2026, 10, 3));
  });
  it('Nd is N days before now', () => {
    expect(parseDateBound('7d', 'since', now)).toBe(now - 7 * 86_400_000);
    expect(parseDateBound(' 1d ', 'until', now)).toBe(now - 86_400_000);
  });
  it('ISO dates are local days; ISO date-times are instants', () => {
    expect(parseDateBound('2026-10-01', 'since', now)).toBe(local(2026, 10, 1));
    expect(parseDateBound('2026-10-01', 'until', now)).toBe(local(2026, 10, 2));
    expect(parseDateBound('2026-10-01T12:00:00Z', 'since', now)).toBe(Date.UTC(2026, 9, 1, 12));
  });
  it('rejects anything else in PT-BR', () => {
    for (const v of ['amanhã', '2026-02-30', '0d', '9999d', '10/01/2026', '', 'drop table']) {
      expect(() => parseDateBound(v, 'since', now), v).toThrow(/data inválida/);
    }
  });
});
