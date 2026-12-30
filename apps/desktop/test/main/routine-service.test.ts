import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AutonomyState, Project, Routine, RoutineInput, SessionInfo, SessionSpec, Task, VoiceEventName } from '@jarbas/protocol';
import type { Clock } from '@jarbas/voice';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoutineService } from '../../src/main/routines/routine-service';
import { SAMPLE_ROUTINES } from '../../src/main/routines/store';
import type { MainToRenderer } from '../../src/shared/ipc';

/** The sample seeded until 2026-12: still the routine a user of that time has. */
const BOM_DIA: Routine = { id: 'bom-dia-jarbas', name: 'Bom dia, Jarbas', enabled: false, trigger: { kind: 'phrase', text: 'bom dia Jarbas' }, actions: [{ kind: 'briefing' }] };

class FakeClock implements Clock {
  #now: number;
  #seq = 0;
  readonly #timers = new Map<number, { at: number; fn: () => void }>();
  constructor(start: number) {
    this.#now = start;
  }
  now(): number {
    return this.#now;
  }
  setTimeout(fn: () => void, ms: number): () => void {
    const id = ++this.#seq;
    this.#timers.set(id, { at: this.#now + ms, fn });
    return () => void this.#timers.delete(id);
  }
  advance(ms: number): void {
    const end = this.#now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.#timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.#timers.delete(next[0]);
      this.#now = next[1].at;
      next[1].fn();
    }
    this.#now = end;
  }
}
const dirs: string[] = [];
const services: RoutineService[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 20; i++) await flush();
};
/** 2026-10-15 07:59:00 local. */
const START = new Date(2026, 9, 15, 7, 59, 0, 0).getTime();
const project: Project = { root: 'c:\\work\\app', displayRoot: 'C:\\Work\\App', realRoot: 'C:\\Work\\App', name: 'app', createdAt: 1 };

interface Options {
  file?: unknown;
  available?: boolean;
  sendOk?: () => boolean;
  autonomy?: AutonomyState['global'];
}
function setup(o: Options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-routines-svc-'));
  dirs.push(root);
  const userDataDir = path.join(root, 'desktop');
  fs.mkdirSync(userDataDir, { recursive: true });
  const file = path.join(userDataDir, 'routines.json');
  if (o.file !== undefined) fs.writeFileSync(file, typeof o.file === 'string' ? o.file : JSON.stringify(o.file));
  const clock = new FakeClock(START);
  const toRenderer: MainToRenderer[] = [];
  const events: { event: VoiceEventName; detail: unknown }[] = [];
  const spoken: string[] = [];
  const said: string[] = [];
  const specs: SessionSpec[] = [];
  const levels: string[] = [];
  const claps3: boolean[] = [];
  const stops: string[] = [];
  const svc = new RoutineService({
    userDataDir,
    bridge: {
      sayRoutine: async (t) => void said.push(t),
      listProjects: async () => [project],
      listTasks: async (): Promise<Task[]> => [],
      listBrainRequests: async () => [],
      listSessions: async (): Promise<SessionInfo[]> => [],
      getAutonomy: async () => ({ global: o.autonomy ?? 'perguntar', projects: {} }),
      setAutonomy: async (l) => void levels.push(l),
      spawnSession: async (s) => void specs.push(s),
      newConversation: async () => {},
      runSkill: async () => {},
      voiceEvent: async (event, detail) => void events.push({ event, detail }),
      send: (m) => {
        if (o.sendOk && !o.sendOk()) return false;
        toRenderer.push(m);
        return true;
      },
    },
    voice: {
      isAvailable: () => o.available ?? true,
      speak: (t) => (spoken.push(t), true),
      setEnabled: async () => {},
      setMuted: async () => {},
      setClaps3: (on) => void claps3.push(on),
      stopSpeaking: () => {
        stops.push('speech');
        svc.stopFromVoice();
      },
    },
    world: {
      playMusic: (_a, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => (stops.push('music'), resolve(true)), { once: true });
        }),
      openSite: async () => {},
      news: async () => ({ lines: [], partial: false }),
      userName: async () => 'Ana',
    },
    clock,
    log: () => {},
  });
  services.push(svc);
  const states = () => toRenderer.filter((m): m is Extract<MainToRenderer, { type: 'routines_state' }> => m.type === 'routines_state').map((m) => m.state);
  const last = () => states().at(-1)!;
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; routines: Routine[] };
  const routines = () => events.filter((e) => e.event === 'routine').map((e) => e.detail);
  return { svc, file, clock, toRenderer, events, spoken, said, specs, levels, claps3, stops, states, last, saved, routines };
}
const input = (over: Partial<RoutineInput> = {}): RoutineInput => ({ id: 'r-1', name: 'Minha rotina', enabled: true, trigger: { kind: 'phrase', text: 'oi Jarbas' }, actions: [{ kind: 'speak', text: 'Olá.' }], ...over });

describe('RoutineService (spec §1/§3/§5/§6)', () => {
  it('first load: the two disabled samples are created, saved and emitted; no claps3 mode (both disabled)', async () => {
    const t = setup();
    await t.svc.start();
    expect(t.last()).toEqual({ routines: SAMPLE_ROUTINES });
    expect(t.saved()).toEqual({ version: 1, routines: SAMPLE_ROUTINES });
    expect(t.claps3).toEqual([false]);
  });

  it('an invalid file: an empty list (no samples), emitted; a valid file is loaded as is', async () => {
    const bad = setup({ file: 'not json' });
    await bad.svc.start();
    expect(bad.last()).toEqual({ routines: [] });
    const r: Routine = { ...SAMPLE_ROUTINES[0]!, enabled: true, lastRunAt: 5 };
    const good = setup({ file: { version: 1, routines: [r] } });
    await good.svc.start();
    expect(good.last()).toEqual({ routines: [r] });
    expect(good.claps3).toEqual([true]);
  });

  it('an invalid file (or one breaking the limits) is kept aside before the first routines_set writes the new list', async () => {
    for (const file of ['not json', { version: 1, routines: [{ ...BOM_DIA, id: 'a' }, { ...BOM_DIA, id: 'b' }] }]) {
      const t = setup({ file });
      await t.svc.start();
      expect(t.last()).toEqual({ routines: [] });
      const original = fs.readFileSync(t.file, 'utf8');
      t.svc.onRenderer({ type: 'routines_set', routine: input() });
      await settle();
      expect(t.saved().routines.map((r) => r.id)).toEqual(['r-1']);
      const dirOf = path.dirname(t.file);
      expect(fs.readdirSync(dirOf).sort()).toEqual(['routines.json', `routines.json.invalid-${START}`]);
      expect(fs.readFileSync(path.join(dirOf, `routines.json.invalid-${START}`), 'utf8')).toBe(original);
    }
  });

  it('routines_set inserts or replaces by id (keeping lastRunAt), saves and emits; routines_delete removes', async () => {
    const t = setup({ file: { version: 1, routines: [{ ...BOM_DIA, lastRunAt: 42 }] } });
    await t.svc.start();
    t.svc.onRenderer({ type: 'routines_set', routine: input() });
    await settle();
    expect(t.last().routines.map((r) => r.id)).toEqual(['bom-dia-jarbas', 'r-1']);
    t.svc.onRenderer({ type: 'routines_set', routine: { ...BOM_DIA, enabled: true } });
    await settle();
    expect(t.last().routines[0]).toEqual({ ...BOM_DIA, enabled: true, lastRunAt: 42 });
    expect(t.saved().routines[0]!.lastRunAt).toBe(42);
    t.svc.onRenderer({ type: 'routines_delete', id: 'bom-dia-jarbas' });
    await settle();
    expect(t.last().routines.map((r) => r.id)).toEqual(['r-1']);
    expect(t.saved().routines.map((r) => r.id)).toEqual(['r-1']);
  });

  it('a file with two phrases that differ only by the name still loads and its routines can be switched; a new clash is refused', async () => {
    const both: Routine[] = [BOM_DIA, { ...BOM_DIA, id: 'meu', name: 'Meu bom dia', trigger: { kind: 'phrase', text: 'bom dia' } }];
    const t = setup({ file: { version: 1, routines: both } });
    await t.svc.start();
    t.svc.onRenderer({ type: 'routines_set', routine: { ...both[0]!, enabled: true } });
    await settle();
    expect(t.last().routines.map((r) => r.enabled)).toEqual([true, false]);
    t.svc.onRenderer({ type: 'routines_set', routine: input({ trigger: { kind: 'phrase', text: 'Jarbas, bom dia' } }) });
    await settle();
    expect(t.last().routines).toHaveLength(2);
  });

  it('routines_set refused by the service when routineProblems finds something (reserved phrase, duplicate phrase, second claps3, 21st routine)', async () => {
    const t = setup({ file: { version: 1, routines: [BOM_DIA, ...SAMPLE_ROUTINES] } });
    await t.svc.start();
    const before = t.states().length;
    t.svc.onRenderer({ type: 'routines_set', routine: input({ trigger: { kind: 'phrase', text: 'cancela' } }) });
    t.svc.onRenderer({ type: 'routines_set', routine: input({ trigger: { kind: 'phrase', text: 'BOM DIA, JARBAS!' } }) });
    t.svc.onRenderer({ type: 'routines_set', routine: input({ trigger: { kind: 'claps3' } }) });
    // a brain_say that reads as confirmo/recuso N (brain_say_reserved): a routine never confirms nor refuses
    t.svc.onRenderer({ type: 'routines_set', routine: input({ actions: [{ kind: 'brain_say', text: 'Confirmo 3' }] }) });
    await settle();
    expect(t.states().length).toBe(before);
    expect(t.saved().routines).toEqual([BOM_DIA, ...SAMPLE_ROUTINES]);
    for (let i = 0; i < 18; i++) t.svc.onRenderer({ type: 'routines_set', routine: input({ id: `d-${i}`, trigger: { kind: 'daily', hour: 9, minute: i } }) });
    await settle();
    expect(t.last().routines).toHaveLength(20);
    t.svc.onRenderer({ type: 'routines_set', routine: input({ id: 'd-99', trigger: { kind: 'daily', hour: 10, minute: 0 } }) });
    await settle();
    expect(t.last().routines).toHaveLength(20);
  });

  it('phrase(): an enabled phrase routine runs (lastRunAt stamped, audited with the trigger only); disabled or unknown: false', async () => {
    const t = setup({ file: { version: 1, routines: [{ ...BOM_DIA, enabled: true, actions: [{ kind: 'speak', text: 'Oi.' }] }] } });
    await t.svc.start();
    expect(t.svc.phrase('Bom dia, Jarbas!')).toBe(true);
    await settle();
    expect(t.spoken).toEqual(['Oi.']);
    expect(t.saved().routines[0]!.lastRunAt).toBe(START);
    expect(t.routines()).toEqual([{ trigger: 'phrase', actions: 1, ok: true }]);
    expect(JSON.stringify(t.events)).not.toMatch(/bom dia|Oi\./);
    expect(t.svc.phrase('boa noite jarbas')).toBe(false);
    t.svc.onRenderer({ type: 'routines_set', routine: { ...BOM_DIA, enabled: false, actions: [{ kind: 'speak', text: 'Oi.' }] } });
    await settle();
    expect(t.svc.phrase('bom dia jarbas')).toBe(false);
  });

  it('claps3(): the enabled claps3 routine runs; none → false; setClaps3 follows the list', async () => {
    const t = setup({ file: { version: 1, routines: [...SAMPLE_ROUTINES] } });
    await t.svc.start();
    expect(t.svc.claps3()).toBe(false);
    t.svc.onRenderer({ type: 'routines_set', routine: { ...SAMPLE_ROUTINES[0]!, enabled: true } });
    await settle();
    expect(t.claps3.at(-1)).toBe(true);
    expect(t.svc.claps3()).toBe(true);
    await settle();
    expect(t.spoken[0]).toBe('Pois não.');
    expect(t.routines()).toEqual([{ trigger: 'claps3', actions: 2, ok: true }]);
    t.svc.onRenderer({ type: 'routines_delete', id: 'tres-palmas' });
    await settle();
    expect(t.claps3.at(-1)).toBe(false);
  });

  it('routines_run runs a disabled routine too (the user\'s click), trigger manual; the island sees `running` while it lasts', async () => {
    const t = setup();
    await t.svc.start();
    t.svc.onRenderer({ type: 'routines_run', id: 'tres-palmas' });
    expect(t.last().running).toBe('tres-palmas');
    await settle();
    expect(t.last().running).toBeUndefined();
    expect(t.routines()).toEqual([{ trigger: 'manual', actions: 2, ok: true }]);
    t.svc.onRenderer({ type: 'routines_run', id: 'nao-existe' });
    await settle();
    expect(t.routines()).toHaveLength(1);
  });

  it('start trigger: once per process, only after load + connection open + voice state emitted, in any order', async () => {
    const t = setup({ file: { version: 1, routines: [{ id: 's', name: 'Início', enabled: true, trigger: { kind: 'start' }, actions: [{ kind: 'speak', text: 'Pronto.' }] }] } });
    t.svc.onVoiceEmitted();
    await t.svc.start();
    await settle();
    expect(t.spoken).toEqual([]);
    t.svc.onDaemonConnected();
    await settle();
    expect(t.spoken).toEqual(['Pronto.']);
    expect(t.routines()).toEqual([{ trigger: 'start', actions: 1, ok: true }]);
    t.svc.onDaemonConnected();
    t.svc.onVoiceEmitted();
    await settle();
    expect(t.spoken).toEqual(['Pronto.']);
  });

  it('start trigger with the voice off: speak is voice_off and the routine still goes on', async () => {
    const t = setup({ available: false, file: { version: 1, routines: [{ id: 's', name: 'Início', enabled: true, trigger: { kind: 'start' }, actions: [{ kind: 'speak', text: 'Pronto.' }, { kind: 'new_conversation' }] }] } });
    await t.svc.start();
    t.svc.onDaemonConnected();
    t.svc.onVoiceEmitted();
    await settle();
    expect(t.routines()).toEqual([{ trigger: 'start', actions: 2, ok: true, code: 'voice_off' }]);
  });

  it('daily: the tick fires once, stamps lastRunAt on disk before running, and tolerates 10 minutes', async () => {
    const daily: Routine = { id: 'd', name: 'Oito horas', enabled: true, trigger: { kind: 'daily', hour: 8, minute: 0 }, actions: [{ kind: 'speak', text: 'Oito.' }] };
    const t = setup({ file: { version: 1, routines: [daily] } });
    await t.svc.start();
    t.svc.onDaemonConnected();
    t.clock.advance(30_000); // 07:59:30
    await settle();
    expect(t.spoken).toEqual([]);
    t.clock.advance(60_000); // ticks at 08:00:00 (due: fires) and 08:00:30 (lastRunAt ≥ due: not again)
    await settle();
    expect(t.spoken).toEqual(['Oito.']);
    expect(t.saved().routines[0]!.lastRunAt).toBe(new Date(2026, 9, 15, 8, 0, 0, 0).getTime());
    t.clock.advance(5 * 60_000); // 08:05:30, several ticks
    await settle();
    expect(t.spoken).toEqual(['Oito.']);
    // a restart at 08:07 with yesterday's lastRunAt: within the tolerance, fires; at 08:11 it does not
    const late = setup({ file: { version: 1, routines: [{ ...daily, lastRunAt: START - 86_400_000 }] } });
    late.clock.advance(8 * 60_000); // 08:07
    await late.svc.start();
    late.svc.onDaemonConnected();
    late.clock.advance(30_000);
    await settle();
    expect(late.spoken).toEqual(['Oito.']);
    const missed = setup({ file: { version: 1, routines: [{ ...daily, lastRunAt: START - 86_400_000 }] } });
    missed.clock.advance(12 * 60_000); // 08:11
    await missed.svc.start();
    missed.svc.onDaemonConnected();
    missed.clock.advance(60_000);
    await settle();
    expect(missed.spoken).toEqual([]);
  });

  it('daily while the control connection is closed: nothing stamped or run; it opens at 08:04 → fires once; closed again → held', async () => {
    const daily: Routine = { id: 'd', name: 'Oito horas', enabled: true, trigger: { kind: 'daily', hour: 8, minute: 0 }, actions: [{ kind: 'speak', text: 'Oito.' }] };
    const t = setup({ file: { version: 1, routines: [daily] } });
    await t.svc.start();
    // never connected yet: 08:00 comes and goes (ticks at 08:00:00 … 08:03:30)
    t.clock.advance(4 * 60_000 + 30_000); // 08:03:30
    await settle();
    expect(t.spoken).toEqual([]);
    expect(t.routines()).toEqual([]);
    expect(t.saved().routines[0]!.lastRunAt).toBeUndefined();
    t.clock.advance(30_000); // 08:04:00
    t.svc.onDaemonConnected();
    await settle();
    expect(t.spoken).toEqual(['Oito.']);
    expect(t.saved().routines[0]!.lastRunAt).toBe(new Date(2026, 9, 15, 8, 4, 0, 0).getTime());
    t.clock.advance(5 * 60_000);
    await settle();
    expect(t.spoken).toEqual(['Oito.']);
    // the next day: the connection drops before 08:00 and comes back at 08:02 → once, at the reconnect
    t.svc.onDaemonDisconnected();
    t.clock.advance(new Date(2026, 9, 16, 8, 2, 0, 0).getTime() - t.clock.now());
    await settle();
    expect(t.spoken).toEqual(['Oito.']);
    t.svc.onDaemonConnected();
    t.clock.advance(60_000);
    await settle();
    expect(t.spoken).toEqual(['Oito.', 'Oito.']);
    // a drop past the tolerance: never caught up
    t.svc.onDaemonDisconnected();
    t.clock.advance(new Date(2026, 9, 17, 8, 11, 0, 0).getTime() - t.clock.now());
    t.svc.onDaemonConnected();
    t.clock.advance(60_000);
    await settle();
    expect(t.spoken).toEqual(['Oito.', 'Oito.']);
  });

  it('routines_state is deduplicated, resent on demand and on connection, and remembered only when delivered', async () => {
    let ok = false;
    const t = setup({ sendOk: () => ok });
    await t.svc.start();
    expect(t.states()).toHaveLength(0);
    ok = true;
    t.svc.resend();
    expect(t.states()).toHaveLength(1);
    t.svc.onDaemonConnected();
    expect(t.states()).toHaveLength(2);
    t.svc.onRenderer({ type: 'routines_run', id: 'nao-existe' });
    await settle();
    expect(t.states()).toHaveLength(2);
  });

  it('the audit waits for the connection and carries codes only; lower_autonomy equal is a no-op; brain_say goes through sayRoutine', async () => {
    const t = setup({ file: { version: 1, routines: [{ id: 'm', name: 'Mista', enabled: true, trigger: { kind: 'start' }, actions: [{ kind: 'lower_autonomy', level: 'perguntar' }, { kind: 'brain_say', text: 'resuma o dia' }, { kind: 'open_project', projectId: 'c:\\work\\app' }] }] } });
    await t.svc.start();
    t.svc.onRenderer({ type: 'routines_run', id: 'm' });
    await settle();
    expect(t.levels).toEqual([]);
    expect(t.said).toEqual(['resuma o dia']);
    expect(t.specs[0]).toMatchObject({ preset: 'claude' });
    expect(t.routines()).toEqual([{ trigger: 'manual', actions: 3, ok: true }]);
    for (const e of t.events) expect(Object.keys(e.detail as object).sort()).toEqual(['actions', 'ok', 'trigger']);
  });
});

describe('Plan 3S-1: the routines around a restore (suspend / reload)', () => {
  const daily: Routine = { id: 'd', name: 'Oito horas', enabled: true, trigger: { kind: 'daily', hour: 8, minute: 0 }, actions: [{ kind: 'speak', text: 'Oito.' }] };
  const claps: Routine = { id: 'c', name: 'Palmas', enabled: true, trigger: { kind: 'claps3' }, actions: [{ kind: 'speak', text: 'Palmas.' }] };

  it('suspend waits for a pending save and holds every trigger (dialog, phrase, claps, daily tick); reload reads the restored file, syncs claps3, emits and ticks again', async () => {
    const t = setup({ file: { version: 1, routines: [daily] } });
    await t.svc.start();
    t.svc.onDaemonConnected();
    // a change still being written when the restore starts: on disk before suspend resolves
    t.svc.onRenderer({ type: 'routines_set', routine: input() });
    await t.svc.suspend();
    expect(t.saved().routines.map((r) => r.id)).toEqual(['d', 'r-1']);
    t.svc.onRenderer({ type: 'routines_delete', id: 'r-1' });
    t.svc.onRenderer({ type: 'routines_run', id: 'r-1' });
    expect(t.svc.phrase('oi Jarbas')).toBe(false);
    t.clock.advance(2 * 60_000); // 08:01: the daily routine would be due
    await settle();
    expect(t.spoken).toEqual([]);
    expect(t.saved().routines.map((r) => r.id)).toEqual(['d', 'r-1']);
    // the restored file (another list), read without seeding the samples
    fs.writeFileSync(t.file, JSON.stringify({ version: 1, routines: [claps] }));
    await t.svc.reload();
    expect(t.last().routines.map((r) => r.id)).toEqual(['c']);
    expect(t.claps3.at(-1)).toBe(true);
    expect(t.svc.claps3()).toBe(true);
    await settle();
    expect(t.spoken).toEqual(['Palmas.']);
    // the tick runs again: a daily routine restored at 08:01 (never run) fires at the next tick, within its tolerance
    fs.writeFileSync(t.file, JSON.stringify({ version: 1, routines: [daily] }));
    await t.svc.reload();
    t.clock.advance(30_000);
    await settle();
    expect(t.spoken).toEqual(['Palmas.', 'Oito.']);
  });

  it('a save or delete asked while suspended is refused out loud, and nothing is saved', async () => {
    const t = setup({ file: { version: 1, routines: [claps] } });
    await t.svc.start();
    await t.svc.suspend();
    const refusals = () => t.toRenderer.filter((m) => m.type === 'routines_refused');
    t.svc.onRenderer({ type: 'routines_set', routine: input() });
    t.svc.onRenderer({ type: 'routines_delete', id: 'c' });
    await settle();
    expect(refusals()).toEqual([{ type: 'routines_refused' }, { type: 'routines_refused' }]);
    expect(t.saved().routines.map((r) => r.id)).toEqual(['c']);
  });

  it('reload with no routines.json (a backup without it): an empty list, the samples are not seeded, nothing written', async () => {
    const t = setup({ file: { version: 1, routines: [claps] } });
    await t.svc.start();
    expect(t.claps3.at(-1)).toBe(true);
    await t.svc.suspend();
    fs.rmSync(t.file);
    await t.svc.reload();
    expect(t.last().routines).toEqual([]);
    expect(t.claps3.at(-1)).toBe(false);
    await settle();
    expect(fs.existsSync(t.file)).toBe(false);
    expect(SAMPLE_ROUTINES.length).toBeGreaterThan(0);
  });
});

describe('RoutineService: the router (Frente 2)', () => {
  const phrase = (id: string, text: string, enabled = true): RoutineInput => input({ id, trigger: { kind: 'phrase', text }, enabled });

  it('catalog(): only enabled phrase routines, id and phrase, nothing else; at most 20; empty before loading', async () => {
    const t = setup();
    expect(t.svc.catalog()).toEqual([]);
    await t.svc.start();
    t.svc.onRenderer({ type: 'routines_set', routine: phrase('a', 'bom dia') });
    t.svc.onRenderer({ type: 'routines_set', routine: phrase('b', 'modo foco', false) });
    t.svc.onRenderer({ type: 'routines_set', routine: input({ id: 'c', trigger: { kind: 'claps3' } }) });
    t.svc.onRenderer({ type: 'routines_set', routine: input({ id: 'd', trigger: { kind: 'daily', hour: 8, minute: 0 } }) });
    expect(t.svc.catalog()).toEqual([{ id: 'a', phrase: 'bom dia' }]);
    expect(JSON.stringify(t.svc.catalog())).not.toContain('Olá');
  });

  it('fireByRouter(): runs an enabled phrase routine (as a phrase trigger, lastRunAt stamped); anything else is refused and runs nothing', async () => {
    const t = setup();
    await t.svc.start();
    t.svc.onRenderer({ type: 'routines_set', routine: phrase('a', 'bom dia') });
    t.svc.onRenderer({ type: 'routines_set', routine: phrase('b', 'modo foco', false) });
    t.svc.onRenderer({ type: 'routines_set', routine: input({ id: 'c', trigger: { kind: 'claps3' } }) });
    expect(t.svc.fireByRouter('b')).toBe(false);
    expect(t.svc.fireByRouter('c')).toBe(false);
    expect(t.svc.fireByRouter('zzz')).toBe(false);
    await settle();
    expect(t.spoken).toEqual([]);
    expect(t.svc.fireByRouter('a')).toBe(true);
    await settle();
    expect(t.spoken).toEqual(['Olá.']);
    expect(t.routines().at(-1)).toMatchObject({ trigger: 'phrase', ok: true });
    expect(t.saved().routines.find((r) => r.id === 'a')!.lastRunAt).toBeDefined();
  });

  it('a suspended service neither offers nor runs routines', async () => {
    const t = setup();
    await t.svc.start();
    t.svc.onRenderer({ type: 'routines_set', routine: phrase('a', 'bom dia') });
    await t.svc.suspend();
    expect(t.svc.catalog()).toEqual([]);
    expect(t.svc.fireByRouter('a')).toBe(false);
  });
});


describe('RoutineService: the interval trigger and the monitor (Lote G)', () => {
  const every = (minutes: number, over: Partial<Routine> = {}): Routine => ({ id: 'iv', name: 'Monitor', enabled: true, trigger: { kind: 'intervalo', minutes }, actions: [{ kind: 'speak', text: 'Rodou.' }], ...over });

  it('a new interval routine runs at the first tick (the baseline), then every N minutes; nextRunAt is saved', async () => {
    const t = setup({ file: { version: 1, routines: [every(5)] } });
    await t.svc.start();
    t.svc.onDaemonConnected();
    await settle();
    expect(t.spoken).toEqual(['Rodou.']);
    expect(t.saved().routines[0]!.nextRunAt).toBe(START + 5 * 60_000);
    t.clock.advance(4 * 60_000);
    await settle();
    expect(t.spoken).toHaveLength(1);
    t.clock.advance(60_000);
    await settle();
    expect(t.spoken).toHaveLength(2);
    expect(t.routines().at(-1)).toEqual({ trigger: 'intervalo', actions: 1, ok: true });
  });

  it('after a long sleep it runs ONCE (no catch-up storm) and the clock restarts', async () => {
    const t = setup({ file: { version: 1, routines: [every(5, { nextRunAt: START - 3 * 3_600_000 })] } });
    await t.svc.start();
    t.svc.onDaemonConnected();
    await settle();
    expect(t.spoken).toEqual(['Rodou.']);
    t.clock.advance(60_000);
    await settle();
    expect(t.spoken).toHaveLength(1);
    expect(t.saved().routines[0]!.nextRunAt).toBe(START + 5 * 60_000);
  });

  it('holds while the connection is closed and while the routine is disabled', async () => {
    const t = setup({ file: { version: 1, routines: [every(5), every(5, { id: 'off', enabled: false })] } });
    await t.svc.start();
    t.clock.advance(10 * 60_000);
    await settle();
    expect(t.spoken).toEqual([]);
    t.svc.onDaemonConnected();
    await settle();
    expect(t.spoken).toEqual(['Rodou.']);
  });

  it('at most 48 runs a local day; the next day starts again', async () => {
    const t = setup({ file: { version: 1, routines: [every(5, { runs: { day: '2026-10-15', n: 48 } })] } });
    await t.svc.start();
    t.svc.onDaemonConnected();
    t.clock.advance(60 * 60_000);
    await settle();
    expect(t.spoken).toEqual([]);
    t.clock.advance(15 * 3_600_000 + 8 * 60_000); // 08:59 + 15 h 08 = 00:07 of the next day
    await settle();
    expect(t.spoken.length).toBeGreaterThanOrEqual(1);
    // the saves queued while it waited out the cap are written one after the other
    await vi.waitFor(() => expect(t.saved().routines[0]!.runs).toEqual({ day: '2026-10-16', n: 1 }), { timeout: 20_000 });
  }, 30_000);

  it('editing the interval restarts its clock; editing something else keeps nextRunAt and the day count', async () => {
    const t = setup({ file: { version: 1, routines: [every(60, { nextRunAt: START + 40 * 60_000, runs: { day: '2026-10-15', n: 3 } })] } });
    await t.svc.start();
    t.svc.onRenderer({ type: 'routines_set', routine: { id: 'iv', name: 'Outro nome', enabled: true, trigger: { kind: 'intervalo', minutes: 60 }, actions: [{ kind: 'speak', text: 'Rodou.' }] } });
    await settle();
    expect(t.saved().routines[0]).toMatchObject({ name: 'Outro nome', nextRunAt: START + 40 * 60_000, runs: { day: '2026-10-15', n: 3 } });
    t.svc.onRenderer({ type: 'routines_set', routine: { id: 'iv', name: 'Outro nome', enabled: true, trigger: { kind: 'intervalo', minutes: 30 }, actions: [{ kind: 'speak', text: 'Rodou.' }] } });
    await settle();
    expect(t.saved().routines[0]!.nextRunAt).toBeUndefined();
    expect(t.saved().routines[0]!.runs).toEqual({ day: '2026-10-15', n: 3 });
  });
});

describe('Modo Jarvis: "Parar" and what was said', () => {
  const music: Routine = { id: 'm', name: 'M', enabled: true, trigger: { kind: 'claps3' }, actions: [{ kind: 'greet' }, { kind: 'music', track: '08mG3Y1vljYA6bvDt4Wqkj', seconds: 15 }, { kind: 'speak', text: 'Nunca.' }] };

  it('routines_stop pauses the music, stops the speech and ends the routine; the lines said stay on the screen, not in the file', async () => {
    const t = setup({ file: { version: 1, routines: [music] } });
    await t.svc.start();
    t.svc.onDaemonConnected();
    expect(t.svc.claps3()).toBe(true);
    await settle();
    expect(t.last()).toMatchObject({ running: 'm', said: 'Bom dia, Ana.' });
    t.svc.onRenderer({ type: 'routines_stop' });
    await settle();
    expect(t.stops.sort()).toEqual(['music', 'speech']);
    expect(t.spoken).toEqual(['Bom dia, Ana.']);
    expect(t.last().running).toBeUndefined();
    expect(t.last().said).toBe('Bom dia, Ana.');
    expect(JSON.stringify(t.saved())).not.toContain('Ana');
    expect(t.routines()).toEqual([{ trigger: 'claps3', actions: 3, ok: false, failedAt: 1, code: 'stopped' }]);
  });

  it('"parar" by voice (stopFromVoice) stops it as well; with nothing running it does nothing', async () => {
    const t = setup({ file: { version: 1, routines: [music] } });
    await t.svc.start();
    t.svc.onDaemonConnected();
    t.svc.stopFromVoice();
    t.svc.claps3();
    await settle();
    t.svc.stopFromVoice();
    await settle();
    expect(t.stops).toEqual(['music']);
    expect(t.last().running).toBeUndefined();
  });
});
