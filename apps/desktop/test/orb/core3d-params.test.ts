import { describe, expect, it } from 'vitest';
import { type CoreState, PARTICLES_MAX, coreParams } from '../../src/renderer/orb/core3d-params';

const STATES: CoreState[] = ['idle', 'listening', 'thinking', 'speaking', 'confirm', 'error', 'muted'];
const speed = (s: CoreState) => Math.max(...coreParams(s, 0, 0, 'full').ringSpeeds.map(Math.abs));

describe('coreParams: colours', () => {
  it('cyan hologram by default, amber for a confirmation, red for an error, dim when muted', () => {
    for (const s of ['idle', 'listening', 'thinking', 'speaking'] as const) expect(coreParams(s, 0, 0, 'full').color, s).toBe(0x5fd0ff);
    expect(coreParams('confirm', 0, 0, 'full').color).toBe(0xffb347);
    expect(coreParams('error', 0, 0, 'full').color).toBe(0xff4b5c);
    const muted = coreParams('muted', 0, 0, 'full');
    expect(muted.color).not.toBe(0x5fd0ff);
    expect(muted.glow).toBeLessThan(0.25);
    expect(Math.min(...STATES.filter((s) => s !== 'muted').map((s) => coreParams(s, 0, 0, 'full').glow))).toBeGreaterThan(muted.glow * 2);
  });
});

describe('coreParams: rings', () => {
  it('thinking spins the rings several times faster than idle; muted is nearly still; three rings with mixed directions', () => {
    expect(speed('thinking')).toBeGreaterThan(speed('idle') * 8);
    expect(speed('muted')).toBeLessThan(speed('idle') / 3);
    for (const s of STATES) {
      const r = coreParams(s, 0, 0, 'full').ringSpeeds;
      expect(r).toHaveLength(3);
      expect(Math.sign(r[0]) !== Math.sign(r[1])).toBe(true);
    }
  });
});

describe('coreParams: pulse', () => {
  it('listening follows the mic level: louder → bigger swing and bigger instantaneous push', () => {
    const quiet = coreParams('listening', 0, 0.3, 'full');
    const loud = coreParams('listening', 1, 0.3, 'full');
    expect(loud.pulseAmp).toBeGreaterThan(quiet.pulseAmp * 2);
    expect(loud.pulse).toBeGreaterThan(quiet.pulse);
    expect(loud.displacement).toBeGreaterThan(quiet.displacement);
    expect(loud.glow).toBeGreaterThan(quiet.glow);
  });
  it('the level is clamped to 0…1 and NaN / Infinity count as silence; other states ignore it', () => {
    expect(coreParams('listening', 7, 1, 'full')).toEqual(coreParams('listening', 1, 1, 'full'));
    expect(coreParams('listening', -3, 1, 'full')).toEqual(coreParams('listening', 0, 1, 'full'));
    expect(coreParams('listening', Number.NaN, 1, 'full')).toEqual(coreParams('listening', 0, 1, 'full'));
    expect(coreParams('listening', Number.POSITIVE_INFINITY, 1, 'full')).toEqual(coreParams('listening', 0, 1, 'full'));
    expect(coreParams('thinking', 1, 2, 'full')).toEqual(coreParams('thinking', 0, 2, 'full'));
  });
  it('the instantaneous pulse never leaves ±pulseAmp, over time, for every state and level', () => {
    for (const s of STATES) {
      for (const lv of [0, 0.3, 1]) {
        for (let i = 0; i < 400; i++) {
          const p = coreParams(s, lv, i * 0.037, 'full');
          expect(Math.abs(p.pulse), `${s} ${lv} ${i}`).toBeLessThanOrEqual(p.pulseAmp + 1e-9);
        }
      }
    }
  });
  it('idle breathes slowly (a 4 s cycle), speaking moves faster than idle, muted does not move at all', () => {
    const trace = (s: CoreState) => Array.from({ length: 200 }, (_, i) => coreParams(s, 0, i * 0.05, 'full').pulse);
    const crossings = (a: number[]) => a.slice(1).filter((v, i) => Math.sign(v) !== Math.sign(a[i]!) && v !== 0).length;
    expect(crossings(trace('speaking'))).toBeGreaterThan(crossings(trace('idle')) * 3);
    expect(trace('muted').every((v) => v === 0)).toBe(true);
    expect(coreParams('idle', 0, 1, 'full').pulse).toBeCloseTo(0.03, 6); // sin(2π · 0.25 · 1) = 1
  });
  it('is deterministic in (state, level, t, quality)', () => {
    expect(coreParams('speaking', 0.4, 3.3, 'light')).toEqual(coreParams('speaking', 0.4, 3.3, 'light'));
  });
});

describe('coreParams: quality', () => {
  it('light: no bloom layer and a thinner particle field than full; muted has no bloom either way', () => {
    for (const s of STATES.filter((x) => x !== 'muted')) {
      const full = coreParams(s, 0, 0, 'full');
      const light = coreParams(s, 0, 0, 'light');
      expect(full.bloom, s).toBe(true);
      expect(light.bloom, s).toBe(false);
      expect(light.particleCount, s).toBeLessThan(full.particleCount);
    }
    expect(coreParams('muted', 0, 0, 'full').bloom).toBe(false);
  });
  it('the particle count never exceeds the buffer of its quality, and a muted core shows few', () => {
    for (const q of ['full', 'light'] as const) {
      for (const s of STATES) {
        const n = coreParams(s, 1, 0, q).particleCount;
        expect(n).toBeGreaterThan(0);
        expect(n).toBeLessThanOrEqual(PARTICLES_MAX[q]);
      }
      expect(coreParams('muted', 0, 0, q).particleCount).toBeLessThan(coreParams('idle', 0, 0, q).particleCount / 2);
    }
  });
});
