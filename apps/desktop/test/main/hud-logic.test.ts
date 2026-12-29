import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type HudDisplay, DEFAULT_HUD_PREFS, HudPrefs, chooseHudDisplay, displayLabel, hudDefaultEnabled, hudEnabled, planHud, samePlan } from '../../src/main/hud/logic';
import { HudPrefsStore } from '../../src/main/hud/store';
import { HUD_GPU_EVERY, HUD_STATS_MS, HudStatsService, nvidiaGpuUtil, type OsLike, readStats } from '../../src/main/hud/stats';

const d = (id: number, x: number, w = 1920): HudDisplay => ({ id, bounds: { x, y: 0, w, h: 1080 }, workArea: { x, y: 0, w, h: 1040 } });
const A = d(1, 0);
const B = d(2, 1920);
const C = d(3, 3840);
const auto: HudPrefs = { display: 'auto' };

describe('HUD display choice', () => {
  it('auto: the display that does not hold the canvas, on either side', () => {
    expect(chooseHudDisplay([A, B], 1, 'auto')).toBe(B);
    expect(chooseHudDisplay([A, B], 2, 'auto')).toBe(A);
    // the canvas on the right-hand display of a [left, right] layout and on the left one
    expect(chooseHudDisplay([B, A], 2, 'auto')).toBe(A);
  });
  it('three displays: the first one that is not the canvas display; a saved display that exists wins', () => {
    expect(chooseHudDisplay([A, B, C], 1, 'auto')).toBe(B);
    expect(chooseHudDisplay([A, B, C], 2, 'auto')).toBe(A);
    expect(chooseHudDisplay([A, B, C], 1, 3)).toBe(C);
    // even the one with the canvas, when the user picked it
    expect(chooseHudDisplay([A, B, C], 1, 1)).toBe(A);
  });
  it('a saved display that was unplugged falls back to auto: never a display that does not exist', () => {
    expect(chooseHudDisplay([A, B], 1, 9)).toBe(B);
    expect(chooseHudDisplay([A], 1, 9)).toBe(A);
    expect(chooseHudDisplay([], 1, 'auto')).toBeUndefined();
  });
  it('an unknown canvas display (window not up yet) still gives a display', () => {
    expect(chooseHudDisplay([A, B], undefined, 'auto')).toBe(A);
  });
});

describe('HUD plan', () => {
  const base = { displays: [A, B], primary: A, canvasDisplayId: 1, prefs: auto, overlayOpen: false };
  it('2+ displays: on by default, filling the other display; one display: off by default', () => {
    expect(planHud(base)).toEqual({ kind: 'screen', display: B });
    expect(planHud({ ...base, displays: [A] })).toEqual({ kind: 'off' });
    expect(hudDefaultEnabled(1)).toBe(false);
    expect(hudDefaultEnabled(2)).toBe(true);
  });
  it('the saved off wins with a second display; the saved on does nothing with one', () => {
    expect(planHud({ ...base, prefs: { enabled: false, display: 'auto' } })).toEqual({ kind: 'off' });
    expect(planHud({ ...base, displays: [A], prefs: { enabled: true, display: 'auto' } })).toEqual({ kind: 'off' });
    expect(hudEnabled({ enabled: true, display: 'auto' }, 1)).toBe(true);
  });
  it('one display: the overlay only while it is open, over that display', () => {
    expect(planHud({ ...base, displays: [A], overlayOpen: true })).toEqual({ kind: 'overlay', display: A });
    // the overlay flag is ignored with two displays (the saved switch rules)
    expect(planHud({ ...base, overlayOpen: true })).toEqual({ kind: 'screen', display: B });
  });
  it('removing the HUD display moves the plan to what is left; removing the second display turns it off', () => {
    const p2 = planHud({ ...base, prefs: { display: 2 } });
    expect(p2).toEqual({ kind: 'screen', display: B });
    expect(planHud({ ...base, displays: [A, C], prefs: { display: 2 } })).toEqual({ kind: 'screen', display: C });
    expect(planHud({ ...base, displays: [A], prefs: { display: 2 } })).toEqual({ kind: 'off' });
  });
  it('samePlan compares kind, display and bounds', () => {
    expect(samePlan({ kind: 'off' }, { kind: 'off' })).toBe(true);
    expect(samePlan({ kind: 'off' }, { kind: 'screen', display: A })).toBe(false);
    expect(samePlan({ kind: 'screen', display: A }, { kind: 'screen', display: A })).toBe(true);
    expect(samePlan({ kind: 'screen', display: A }, { kind: 'overlay', display: A })).toBe(false);
    expect(samePlan({ kind: 'screen', display: A }, { kind: 'screen', display: B })).toBe(false);
    expect(samePlan({ kind: 'screen', display: A }, { kind: 'screen', display: { ...A, bounds: { ...A.bounds, w: 1280 } } })).toBe(false);
  });
  it('labels', () => {
    expect(displayLabel(A, 0, true)).toBe('Tela 1 · 1920×1080 (principal)');
    expect(displayLabel(B, 1, false)).toBe('Tela 2 · 1920×1080');
  });
});

describe('HudPrefs (hud.json)', () => {
  const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-hud-')), 'hud.json');
  it('validation: auto or a non-negative integer id; extra keys refused', () => {
    expect(HudPrefs.parse({})).toEqual({ display: 'auto' });
    expect(HudPrefs.parse({ enabled: true, display: 3 })).toEqual({ enabled: true, display: 3 });
    for (const bad of [{ display: 'left' }, { display: -1 }, { display: 1.5 }, { enabled: 'yes' }, { x: 1 }]) expect(HudPrefs.safeParse(bad).success).toBe(false);
  });
  it('first run → the defaults; a save round-trips with no tmp file left', async () => {
    const f = file();
    const s = new HudPrefsStore(f, () => {});
    expect(await s.load()).toEqual(DEFAULT_HUD_PREFS);
    await s.save({ enabled: false, display: 2 });
    expect(await new HudPrefsStore(f, () => {}).load()).toEqual({ enabled: false, display: 2 });
    expect(fs.readdirSync(path.dirname(f))).toEqual(['hud.json']);
  });
  it('an invalid file → defaults and a log line; an invalid save writes nothing', async () => {
    const f = file();
    const logs: string[] = [];
    const s = new HudPrefsStore(f, (m) => logs.push(m));
    for (const raw of ['{', '{"display":"x"}', '{"enabled":1}']) {
      fs.writeFileSync(f, raw);
      expect(await s.load()).toEqual(DEFAULT_HUD_PREFS);
    }
    expect(logs).toHaveLength(3);
    fs.rmSync(f);
    await expect(s.save({ display: 'nope' } as never)).rejects.toThrow();
    expect(fs.existsSync(f)).toBe(false);
  });
});

describe('HUD stats (Node os, only while visible)', () => {
  const cpu = (busy: number, idle: number) => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } });
  const fakeOs = (cpus: ReturnType<typeof cpu>[], total = 16 * 1024 ** 3, free = 4 * 1024 ** 3): OsLike => ({ cpus: () => cpus, totalmem: () => total, freemem: () => free });
  it('memory is used/total; CPU is the busy share since the previous reading (0 on the first)', () => {
    const first = readStats(fakeOs([cpu(100, 900)]), undefined);
    expect(first.stats).toEqual({ cpu: 0, memUsedPct: 75, memUsedMb: 12288, memTotalMb: 16384 });
    const next = readStats(fakeOs([cpu(150, 950)]), first.times);
    expect(next.stats.cpu).toBe(50);
    expect(readStats(fakeOs([cpu(100, 900)]), { busy: 100, total: 1000 }).stats.cpu).toBe(0);
  });
  const service = (gpu: () => Promise<number | undefined>) => {
    const pushed: { gpu?: number }[] = [];
    let tick = () => {};
    const svc = new HudStatsService({ os: fakeOs([cpu(0, 1000)]), push: (s) => void pushed.push(s), gpu, setInterval: (fn) => ((tick = fn), () => void (tick = () => {})) });
    const run = async (n: number) => {
      for (let i = 0; i < n; i++) {
        tick();
        await new Promise((r) => setImmediate(r));
      }
    };
    return { svc, pushed, run };
  };

  it('GPU: asked only while running, every few periods, one call at a time; the value rides on the stats', async () => {
    let calls = 0;
    const t = service(async () => (calls++, 40 + calls));
    expect(calls).toBe(0);
    t.svc.start();
    await new Promise((r) => setImmediate(r));
    await t.run(1);
    expect(calls).toBe(1);
    expect(t.pushed.at(-1)!.gpu).toBe(41);
    await t.run(HUD_GPU_EVERY - 1);
    expect(calls).toBe(2);
    t.svc.stop();
    await t.run(HUD_GPU_EVERY);
    expect(calls).toBe(2);

    let slow = 0;
    const s = service(() => (slow++, new Promise<number>(() => {})));
    s.svc.start();
    await s.run(HUD_GPU_EVERY * 3);
    expect(slow).toBe(1);
  });

  it('GPU absent (no nvidia-smi, or it fails): the field is omitted and it is not asked again while the HUD stays up', async () => {
    for (const gpu of [async () => undefined, async () => Promise.reject(new Error('ENOENT'))]) {
      let calls = 0;
      const t = service(() => (calls++, gpu()));
      t.svc.start();
      await t.run(HUD_GPU_EVERY * 2);
      expect(calls).toBe(1);
      expect(t.pushed.every((p) => !('gpu' in p))).toBe(true);
    }
  });

  it('nvidiaGpuUtil reads the busiest card; anything unreadable is undefined', async () => {
    const run = (code: number, stdout: string) => nvidiaGpuUtil(async (cmd) => (expect(cmd).toBe('nvidia-smi'), { code, stdout }))();
    expect(await run(0, '7\r\n63\r\n')).toBe(63);
    expect(await run(0, '[N/A]\n')).toBeUndefined();
    expect(await run(0, '')).toBeUndefined();
    expect(await run(0, '250\n')).toBeUndefined();
    expect(await run(9, '7\n')).toBeUndefined();
  });

  it('the service has a timer only between start and stop, and pushes immediately then every period', () => {
    const pushed: unknown[] = [];
    let live = 0;
    let tick: (() => void) | undefined;
    const svc = new HudStatsService({
      os: fakeOs([cpu(0, 1000)]),
      push: (s) => void pushed.push(s),
      setInterval: (fn, ms) => {
        expect(ms).toBe(HUD_STATS_MS);
        live++;
        tick = fn;
        return () => void live--;
      },
    });
    expect(live).toBe(0);
    expect(svc.running).toBe(false);
    svc.start();
    svc.start();
    expect(live).toBe(1);
    expect(pushed).toHaveLength(1);
    tick?.();
    expect(pushed).toHaveLength(2);
    svc.stop();
    expect(live).toBe(0);
    expect(svc.running).toBe(false);
    svc.stop();
    expect(live).toBe(0);
  });
});
