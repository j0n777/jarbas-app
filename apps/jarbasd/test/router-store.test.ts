import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ROUTER_DEFAULT_THRESHOLD, ROUTER_THRESHOLD_PRESETS } from '@jarbas/protocol';
import { RouterConfigError, RouterStore } from '../src/router-store';

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-store-'));
  file = path.join(dir, 'router.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('RouterStore', () => {
  it('defaults: off, 0.8, no quick model, US$ 0.10 a day', () => {
    const s = new RouterStore({ file });
    expect(s.config()).toEqual({ enabled: false, threshold: 0.8, quickModel: '', dailyCapUsd: 0.1 });
    expect(s.spentTodayUsd()).toBe(0);
    expect(s.capReached()).toBe(false);
  });

  it('the default threshold is 0.8 (Equilibrado); a value already stored, even the old 0.9, is left alone', () => {
    expect(ROUTER_DEFAULT_THRESHOLD).toBe(0.8);
    expect(ROUTER_THRESHOLD_PRESETS.map((p) => [p.label, p.value])).toEqual([
      ['Cauteloso', 0.9],
      ['Equilibrado', 0.8],
      ['Solto', 0.7],
    ]);
    // every preset is inside the accepted range and is accepted as it is
    const s = new RouterStore({ file });
    for (const p of ROUTER_THRESHOLD_PRESETS) {
      s.set({ threshold: p.value });
      expect(s.config().threshold).toBe(p.value);
    }
    fs.writeFileSync(file, JSON.stringify({ enabled: true, threshold: 0.9, quickModel: '', dailyCapUsd: 0.1 }));
    expect(new RouterStore({ file }).config().threshold).toBe(0.9);
  });

  it('settings persist across instances', () => {
    new RouterStore({ file }).set({ enabled: true, threshold: 0.8, quickModel: 'x/y:free', dailyCapUsd: 1 });
    expect(new RouterStore({ file }).config()).toEqual({ enabled: true, threshold: 0.8, quickModel: 'x/y:free', dailyCapUsd: 1 });
  });

  it('a corrupt or partly bad file reads as the defaults without throwing', () => {
    fs.writeFileSync(file, '{not json');
    expect(new RouterStore({ file }).config().enabled).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ enabled: true, threshold: 7, quickModel: '--bad model', dailyCapUsd: -1, spent: { day: 3 } }));
    expect(new RouterStore({ file }).config()).toEqual({ enabled: true, threshold: 0.8, quickModel: '', dailyCapUsd: 0.1 });
    fs.writeFileSync(file, '"just a string"');
    expect(new RouterStore({ file }).config().enabled).toBe(false);
  });

  it('refuses out-of-range values and changes nothing', () => {
    const s = new RouterStore({ file });
    for (const bad of [{ threshold: 0.49 }, { threshold: 1 }, { threshold: NaN }, { dailyCapUsd: -0.01 }, { dailyCapUsd: 101 }, { quickModel: '--flag x' }, { quickModel: 'a'.repeat(101) }, { enabled: 'yes' as never }]) {
      expect(() => s.set({ enabled: true, ...bad }), JSON.stringify(bad)).toThrow(RouterConfigError);
    }
    expect(s.config()).toEqual({ enabled: false, threshold: 0.8, quickModel: '', dailyCapUsd: 0.1 });
  });

  it('add accumulates, capReached trips at the cap, and the day turning zeroes the counter', () => {
    let now = new Date(2026, 10, 23, 10, 0, 0).getTime();
    const s = new RouterStore({ file, now: () => now });
    s.add(0.04);
    s.add(0.03);
    expect(s.spentTodayUsd()).toBeCloseTo(0.07);
    expect(s.capReached()).toBe(false);
    s.add(0.03);
    expect(s.capReached()).toBe(true);
    s.add(undefined);
    s.add(-5);
    s.add(NaN);
    expect(s.spentTodayUsd()).toBeCloseTo(0.1);
    expect(new RouterStore({ file, now: () => now }).capReached()).toBe(true);
    now = new Date(2026, 10, 24, 0, 1, 0).getTime();
    expect(s.spentTodayUsd()).toBe(0);
    expect(s.capReached()).toBe(false);
    expect(new RouterStore({ file, now: () => now }).spentTodayUsd()).toBe(0);
  });

  it('a cap of zero is always reached', () => {
    const s = new RouterStore({ file });
    s.set({ dailyCapUsd: 0 });
    expect(s.capReached()).toBe(true);
  });

  it('keeps the last 20 decisions, newest last, codes only', () => {
    let n = 0;
    const s = new RouterStore({ file, now: () => ++n });
    for (let i = 0; i < 25; i++) s.record({ tier: 'rapido', risk: 'baixo', outcome: 'quick', reason: `r${i}` });
    const d = s.decisions();
    expect(d).toHaveLength(20);
    expect(d[0]!.reason).toBe('r5');
    expect(d[19]!.reason).toBe('r24');
  });

  it('an unwritable file does not throw (the settings stay in memory)', () => {
    fs.writeFileSync(path.join(dir, 'a-file'), 'x');
    const s = new RouterStore({ file: path.join(dir, 'a-file', 'x', 'router.json') });
    expect(() => s.set({ enabled: true })).not.toThrow();
    expect(s.config().enabled).toBe(true);
  });
});
