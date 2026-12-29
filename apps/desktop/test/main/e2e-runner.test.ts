import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

type Result = { name: string; ok: boolean; code: number | null; timedOut: boolean; ms: number };
type Runner = {
  SUITES: string[];
  runAll(o: { suites?: string[]; run: (name: string) => Promise<{ code: number | null; timedOut?: boolean }>; now?: () => number; log?: (s: string) => void }): Promise<Result[]>;
  formatSummary(r: Result[]): string;
  pickSuites(only?: string): string[];
};
const e2eDir = path.resolve(__dirname, '../e2e');
const load = async () => (await import(/* @vite-ignore */ pathToFileURL(path.join(e2eDir, 'run-all.mjs')).href)) as Runner;

describe('e2e:all runner', () => {
  it('lists exactly the suites on disk (a new *-check.mjs cannot be forgotten)', async () => {
    const { SUITES } = await load();
    // suites that exist but are deliberately not in run-all yet (decision pending): name them here, never silently
    const NOT_IN_RUN_ALL = ['local-model-check'];
    const onDisk = fs
      .readdirSync(e2eDir)
      .filter((f) => /-check\.mjs$/.test(f) || f === 'smoke.mjs')
      .map((f) => f.replace(/\.mjs$/, ''))
      .filter((n) => !NOT_IN_RUN_ALL.includes(n));
    expect([...SUITES].sort()).toEqual(onDisk.sort());
    expect(new Set(SUITES).size).toBe(SUITES.length);
  });

  it('runs every suite even after a failure, and reports each outcome', async () => {
    const { runAll } = await load();
    const ran: string[] = [];
    let t = 0;
    const results = await runAll({
      suites: ['a', 'b', 'c', 'd'],
      now: () => (t += 1000),
      log: () => {},
      run: async (name) => {
        ran.push(name);
        if (name === 'a') return { code: 1 };
        if (name === 'c') return { code: null, timedOut: true };
        if (name === 'd') throw new Error('spawn failed');
        return { code: 0 };
      },
    });
    expect(ran).toEqual(['a', 'b', 'c', 'd']);
    expect(results.map((r) => [r.name, r.ok, r.code, r.timedOut])).toEqual([
      ['a', false, 1, false],
      ['b', true, 0, false],
      ['c', false, null, true],
      ['d', false, null, false],
    ]);
  });

  it('the summary names the failed suites; all green says so', async () => {
    const { formatSummary } = await load();
    const base = { code: 0, timedOut: false, ms: 2000 };
    const green = formatSummary([{ name: 'canvas-check', ok: true, ...base }]);
    expect(green).toContain('1/1 suites passed');
    const mixed = formatSummary([
      { name: 'canvas-check', ok: true, ...base },
      { name: 'dock-check', ok: false, code: 1, timedOut: false, ms: 5000 },
      { name: 'voice-check', ok: false, code: null, timedOut: true, ms: 9000 },
    ]);
    expect(mixed).toContain('1/3 suites passed; failed: dock-check, voice-check');
    expect(mixed).toContain('FAIL (1)');
    expect(mixed).toContain('TIMEOUT');
  });

  it('--only accepts names with or without -check and refuses unknown ones', async () => {
    const { pickSuites, SUITES } = await load();
    expect(pickSuites('canvas, dock-check,smoke')).toEqual(['canvas-check', 'dock-check', 'smoke']);
    expect(pickSuites(undefined)).toEqual(SUITES);
    expect(() => pickSuites('nope')).toThrow(/unknown e2e suite/);
  });
});
