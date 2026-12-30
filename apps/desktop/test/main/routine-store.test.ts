import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROUTINE_DAILY_TOLERANCE_MS, ROUTINE_PHRASE_WORDS_MAX, ROUTINES_MAX, Routine } from '@jarbas/protocol';
import { ROUTINE_DAILY_TOLERANCE, ROUTINE_PHRASE_WORDS, ROUTINES_LIMIT, routineProblems } from '@jarbas/voice';
import { afterAll, describe, expect, it } from 'vitest';
import { RoutineStore, RoutinesFile, SAMPLE_ROUTINES } from '../../src/main/routines/store';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-routines-store-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
/** The sample seeded until 2026-12: still the routine a user of that time has. */
const BOM_DIA: Routine = { id: 'bom-dia-jarbas', name: 'Bom dia, Jarbas', enabled: false, trigger: { kind: 'phrase', text: 'bom dia Jarbas' }, actions: [{ kind: 'briefing' }] };

const sample = (): Routine => ({ ...BOM_DIA, enabled: true, lastRunAt: 1_700_000_000_000 });

describe('RoutineStore (<userData>/routines.json, the VoicePrefsStore pattern)', () => {
  it('no file: fresh and empty (the service seeds the samples); round-trip; invalid or corrupt → empty, not fresh', async () => {
    const file = path.join(dir, 'routines.json');
    const logs: string[] = [];
    const s = new RoutineStore(file, (m) => void logs.push(m));
    expect(await s.load()).toEqual({ routines: [], fresh: true });
    await s.save([sample()]);
    expect(await s.load()).toEqual({ routines: [sample()], fresh: false });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, routines: [sample()] });
    fs.writeFileSync(file, JSON.stringify({ version: 1, routines: [{ ...sample(), actions: [{ kind: 'shell', command: 'dir' }] }] }));
    expect(await s.load()).toEqual({ routines: [], fresh: false });
    fs.writeFileSync(file, 'not json');
    expect(await s.load()).toEqual({ routines: [], fresh: false });
    fs.writeFileSync(file, JSON.stringify({ version: 2, routines: [] }));
    expect(await s.load()).toEqual({ routines: [], fresh: false });
    expect(logs.filter((m) => m.includes('invalid')).length).toBe(3);
  });

  it('an unreadable path (a directory: EISDIR) is an empty list, NOT fresh, and logged', async () => {
    const file = path.join(dir, 'isdir.json');
    fs.mkdirSync(file);
    const logs: string[] = [];
    const s = new RoutineStore(file, (m) => void logs.push(m));
    expect(await s.load()).toEqual({ routines: [], fresh: false });
    expect(logs).toEqual(['routines: file unreadable; using an empty list']);
  });

  it('an invalid file is copied aside (routines.json.invalid-<now>) before the first write over it, once; the copy is byte-exact', async () => {
    const sub = path.join(dir, 'aside');
    fs.mkdirSync(sub);
    const file = path.join(sub, 'routines.json');
    const bad = '{ "version": 1, "routines": [ { "id": "minha", oops } ] }';
    fs.writeFileSync(file, bad);
    const logs: { m: string; x?: Record<string, unknown> }[] = [];
    let now = 1_000;
    const s = new RoutineStore(file, (m, x) => void logs.push({ m, ...(x ? { x } : {}) }), () => now);
    expect(await s.load()).toEqual({ routines: [], fresh: false });
    // loading alone writes nothing
    expect(fs.readdirSync(sub)).toEqual(['routines.json']);
    await s.save([sample()]);
    expect(fs.readdirSync(sub).sort()).toEqual(['routines.json', 'routines.json.invalid-1000']);
    expect(fs.readFileSync(path.join(sub, 'routines.json.invalid-1000'), 'utf8')).toBe(bad);
    expect((await s.load()).routines).toEqual([sample()]);
    now = 2_000;
    await s.save([{ ...sample(), name: 'outra' }]);
    // the file was valid at the last load: no second copy
    expect(fs.readdirSync(sub).sort()).toEqual(['routines.json', 'routines.json.invalid-1000']);
    expect(logs.map((l) => l.x?.code)).toEqual(['routines_invalid', 'routines_set_aside']);
    // codes only: the log never carries the file's content
    expect(JSON.stringify(logs)).not.toContain('minha');
  });

  it('a schema-valid file that breaks the list limits (routineProblems) is treated as invalid: empty, set aside on write', async () => {
    const sub = path.join(dir, 'limits');
    fs.mkdirSync(sub);
    const file = path.join(sub, 'routines.json');
    const twoClaps = { version: 1, routines: [{ ...SAMPLE_ROUTINES[0]!, id: 'a' }, { ...SAMPLE_ROUTINES[0]!, id: 'b' }] };
    expect(RoutinesFile.safeParse(twoClaps).success).toBe(true);
    const text = JSON.stringify(twoClaps);
    fs.writeFileSync(file, text);
    const logs: { m: string; x?: Record<string, unknown> }[] = [];
    const s = new RoutineStore(file, (m, x) => void logs.push({ m, ...(x ? { x } : {}) }), () => 7);
    expect(await s.load()).toEqual({ routines: [], fresh: false });
    expect(logs[0]!.x).toEqual({ code: 'routines_limits', problems: ['claps3_duplicate'] });
    await s.save([sample()]);
    expect(fs.readFileSync(path.join(sub, 'routines.json.invalid-7'), 'utf8')).toBe(text);
    expect((await s.load()).routines).toEqual([sample()]);
  });

  it('an unreadable file that cannot be copied aside is never written over: the save rejects', async () => {
    const file = path.join(dir, 'isdir2.json');
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, 'inside.txt'), 'x');
    const logs: { m: string; x?: Record<string, unknown> }[] = [];
    const s = new RoutineStore(file, (m, x) => void logs.push({ m, ...(x ? { x } : {}) }), () => 9);
    await s.load();
    await expect(s.save([sample()])).rejects.toThrow();
    expect(fs.statSync(file).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(file, 'inside.txt'), 'utf8')).toBe('x');
    expect(logs.map((l) => l.x?.code)).toEqual(['routines_unreadable', 'routines_aside_failed']);
  });

  it('saves are serialized and atomic: the last wins, no tmp file is left; an invalid list is refused unwritten', async () => {
    const sub = path.join(dir, 'serial');
    const file = path.join(sub, 'routines.json');
    const s = new RoutineStore(file, () => {});
    const names = ['a', 'b', 'c', 'd'];
    await Promise.all(names.map((n) => s.save([{ ...sample(), name: n }])));
    expect((await s.load()).routines[0]!.name).toBe('d');
    expect(fs.readdirSync(sub)).toEqual(['routines.json']);
    await expect(s.save(Array.from({ length: ROUTINES_MAX + 1 }, (_, i) => ({ ...sample(), id: `r-${i}` })))).rejects.toThrow();
    await expect(s.save([{ ...sample(), actions: [] }])).rejects.toThrow();
    expect((await s.load()).routines[0]!.name).toBe('d');
  });

  it("the sample is valid and disabled; bom dia is left to the ready routine", () => {
    expect(SAMPLE_ROUTINES.map((r) => Routine.safeParse(r).success)).toEqual([true]);
    expect(SAMPLE_ROUTINES.map((r) => r.enabled)).toEqual([false]);
    expect(SAMPLE_ROUTINES).toHaveLength(1);
    expect(SAMPLE_ROUTINES[0]).toEqual({ id: 'tres-palmas', name: 'Três palmas', enabled: false, trigger: { kind: 'claps3' }, actions: [{ kind: 'speak', text: 'Pois não.' }, { kind: 'briefing' }] });
    expect(routineProblems(SAMPLE_ROUTINES)).toEqual([]);
    expect(RoutinesFile.safeParse({ version: 1, routines: SAMPLE_ROUTINES }).success).toBe(true);
  });

  it("the pure package's limits equal the protocol's", () => {
    expect(ROUTINES_LIMIT).toBe(ROUTINES_MAX);
    expect(ROUTINE_PHRASE_WORDS).toBe(ROUTINE_PHRASE_WORDS_MAX);
    expect(ROUTINE_DAILY_TOLERANCE).toBe(ROUTINE_DAILY_TOLERANCE_MS);
  });
});
