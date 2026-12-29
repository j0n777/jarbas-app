import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Routine, VoiceEventName } from '@jarbas/protocol';
import type { Clock } from '@jarbas/voice';
import { afterEach, describe, expect, it } from 'vitest';
import { RoutineService } from '../../src/main/routines/routine-service';

const dirs: string[] = [];
const services: RoutineService[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise<void>((r) => setTimeout(r, 0));
};
const HOUR = 3_600_000;
const routine = (over: Partial<Routine> = {}): Routine => ({ id: 'bom-dia', name: 'Bom dia', enabled: true, trigger: { kind: 'chegada', awayHours: 4 }, actions: [{ kind: 'speak', text: 'Bom dia!' }], ...over });

async function setup(routines: Routine[], connected = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-arrival-'));
  dirs.push(root);
  const userDataDir = path.join(root, 'desktop');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'routines.json'), JSON.stringify({ version: 1, routines }));
  const clock = { t: new Date(2026, 11, 4, 8, 0, 0).getTime() };
  const fake: Clock = { now: () => clock.t, setTimeout: () => () => {} };
  const spoken: string[] = [];
  const events: { event: VoiceEventName; detail: unknown }[] = [];
  const svc = new RoutineService({
    userDataDir,
    bridge: {
      sayRoutine: async () => {},
      listProjects: async () => [],
      listTasks: async () => [],
      listBrainRequests: async () => [],
      listSessions: async () => [],
      getAutonomy: async () => ({ global: 'perguntar', projects: {} }),
      setAutonomy: async () => {},
      spawnSession: async () => {},
      newConversation: async () => {},
      runSkill: async () => {},
      voiceEvent: async (event, detail) => void events.push({ event, detail }),
      send: () => true,
    },
    voice: { isAvailable: () => true, speak: (t) => (spoken.push(t), true), setEnabled: async () => {}, setMuted: async () => {}, setClaps3: () => {}, stopSpeaking: () => {} },
    world: { playMusic: async () => true, openSite: async () => {}, news: async () => ({ lines: [], partial: false }), userName: async () => '' },
    clock: fake,
    log: () => {},
  });
  services.push(svc);
  await svc.start();
  if (connected) svc.onDaemonConnected();
  await settle();
  return { svc, clock, spoken, events, file: path.join(userDataDir, 'routines.json') };
}

describe('the `chegada` routine trigger (camera): after an absence, once per day', () => {
  it('fires only when the absence reached the routine hours', async () => {
    const t = await setup([routine()]);
    expect(t.svc.arrival(3 * HOUR + 59 * 60_000)).toBe(false);
    await settle();
    expect(t.spoken).toEqual([]);
    expect(t.svc.arrival(4 * HOUR)).toBe(true);
    await settle();
    expect(t.spoken).toEqual(['Bom dia!']);
    expect(t.events.map((e) => e.detail)).toEqual([{ trigger: 'chegada', actions: 1, ok: true }]);
  });

  it('at most once per local day, and again the next day', async () => {
    const t = await setup([routine()]);
    expect(t.svc.arrival(9 * HOUR)).toBe(true);
    await settle();
    expect(t.svc.arrival(9 * HOUR)).toBe(false);
    t.clock.t += 6 * HOUR; // same day, later
    expect(t.svc.arrival(9 * HOUR)).toBe(false);
    t.clock.t += 24 * HOUR; // next day
    expect(t.svc.arrival(9 * HOUR)).toBe(true);
    await settle();
    expect(t.spoken).toEqual(['Bom dia!', 'Bom dia!']);
  });

  it('the day count survives a restart (it is in routines.json)', async () => {
    const t = await setup([routine()]);
    t.svc.arrival(9 * HOUR);
    await settle();
    const saved = JSON.parse(fs.readFileSync(t.file, 'utf8')) as { routines: Routine[] };
    const again = await setup(saved.routines);
    again.clock.t = t.clock.t + HOUR;
    expect(again.svc.arrival(9 * HOUR)).toBe(false);
  });

  it('a disabled routine never fires; a manual run does not use up the day', async () => {
    const off = await setup([routine({ enabled: false })]);
    expect(off.svc.arrival(9 * HOUR)).toBe(false);
    const t = await setup([routine()]);
    t.svc.onRenderer({ type: 'routines_run', id: 'bom-dia' });
    await settle();
    expect(t.spoken).toEqual(['Bom dia!']);
    expect(t.svc.arrival(9 * HOUR)).toBe(true);
  });

  it('only one routine fires per arrival (the first whose threshold was reached)', async () => {
    const t = await setup([routine({ id: 'a', trigger: { kind: 'chegada', awayHours: 12 } }), routine({ id: 'b', actions: [{ kind: 'speak', text: 'B' }] }), routine({ id: 'c', actions: [{ kind: 'speak', text: 'C' }] })]);
    expect(t.svc.arrival(5 * HOUR)).toBe(true);
    await settle();
    expect(t.spoken).toEqual(['B']);
  });

  it('nothing while the daemon connection is closed, and nothing for a bad absence', async () => {
    const t = await setup([routine()], false);
    expect(t.svc.arrival(9 * HOUR)).toBe(false);
    t.svc.onDaemonConnected();
    expect(t.svc.arrival(-1)).toBe(false);
    expect(t.svc.arrival(Number.NaN)).toBe(false);
    expect(t.svc.arrival(9 * HOUR)).toBe(true);
  });
});
