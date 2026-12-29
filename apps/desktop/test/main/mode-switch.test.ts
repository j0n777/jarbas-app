import { describe, expect, it, vi } from 'vitest';
import { ModeSwitcher } from '../../src/main/windows/mode-switch';
import type { AppearanceMode } from '../../src/shared/ipc';

function setup(o: { initial?: AppearanceMode; training?: boolean } = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const state = { saved: o.initial ?? 'canvas', training: o.training ?? false, quitting: false, main: true, failOpen: new Set<AppearanceMode>(), failSave: false, gate: undefined as Promise<void> | undefined };
  const windows = {
    setMode: vi.fn(async (m: AppearanceMode, _force?: boolean) => {
      calls.push(`open:${m}`);
      if (state.gate) await state.gate;
      if (state.failOpen.has(m)) {
        state.main = false;
        throw new Error('no window');
      }
      state.main = true;
    }),
    hasMainWindow: () => state.main,
  };
  const quit = vi.fn(() => calls.push('quit'));
  const emitted: AppearanceMode[] = [];
  const sw = new ModeSwitcher({
    initial: state.saved,
    save: async (m) => {
      calls.push(`save:${m}`);
      if (state.failSave) throw new Error('disk');
      state.saved = m;
    },
    windows,
    isTraining: () => state.training,
    isQuitting: () => state.quitting,
    refuseWhileTraining: async () => void calls.push('refused'),
    audit: (m) => calls.push(`audit:${m}`),
    emitAppearance: () => emitted.push(sw.mode),
    quit,
    log: (m) => logs.push(m),
  });
  return { sw, calls, logs, state, windows, quit, emitted };
}

describe('ModeSwitcher (Plan 3E runtime mode switch; Task 8 fix round 1)', () => {
  it('a switch: saved, audited right after the save (L5: before the windows open), then the windows; the radios get the mode', async () => {
    const t = setup();
    await t.sw.request('system');
    expect(t.calls).toEqual(['save:system', 'audit:system', 'open:system']);
    expect(t.sw.mode).toBe('system');
    expect(t.emitted.at(-1)).toBe('system');
    expect(t.sw.switching).toBe(false);
  });

  it('L5: the audit is recorded even when the windows then fail to open', async () => {
    const t = setup();
    t.state.failOpen.add('system');
    await t.sw.request('system');
    expect(t.calls.slice(0, 3)).toEqual(['save:system', 'audit:system', 'open:system']);
  });

  it('the same mode is a no-op that re-sends the radios; refused while the wake word retrains (nothing saved)', async () => {
    const t = setup();
    await t.sw.request('canvas');
    expect(t.calls).toEqual([]);
    expect(t.emitted).toEqual(['canvas']);
    t.state.training = true;
    await t.sw.request('system');
    expect(t.calls).toEqual(['refused']);
    expect(t.sw.mode).toBe('canvas');
    expect(t.emitted.at(-1)).toBe('canvas');
  });

  it('switching stays true for the whole switch (window-all-closed never quits in between)', async () => {
    const t = setup();
    let release!: () => void;
    t.state.gate = new Promise<void>((r) => (release = r));
    const p = t.sw.request('system');
    await vi.waitFor(() => expect(t.windows.setMode).toHaveBeenCalled());
    expect(t.sw.switching).toBe(true);
    release();
    await p;
    expect(t.sw.switching).toBe(false);
  });

  it('L3: a burst of alternating requests runs the current switch plus at most one more, ending in the last asked mode', async () => {
    const t = setup();
    let release!: () => void;
    t.state.gate = new Promise<void>((r) => (release = r));
    const ps = [t.sw.request('system'), t.sw.request('canvas'), t.sw.request('system'), t.sw.request('canvas'), t.sw.request('system')];
    await vi.waitFor(() => expect(t.windows.setMode).toHaveBeenCalledTimes(1));
    t.state.gate = undefined;
    release();
    await Promise.all(ps);
    // the first (system) ran; the queued slot held only the last (system) = the current mode → nothing more opens
    expect(t.windows.setMode.mock.calls.map((c) => c[0])).toEqual(['system']);
    expect(t.sw.mode).toBe('system');
    const u = setup();
    let rel2!: () => void;
    u.state.gate = new Promise<void>((r) => (rel2 = r));
    const qs = [u.sw.request('system'), u.sw.request('canvas'), u.sw.request('system'), u.sw.request('canvas')];
    await vi.waitFor(() => expect(u.windows.setMode).toHaveBeenCalledTimes(1));
    u.state.gate = undefined;
    rel2();
    await Promise.all(qs);
    expect(u.windows.setMode.mock.calls.map((c) => c[0])).toEqual(['system', 'canvas']);
    expect(u.sw.mode).toBe('canvas');
  });

  it('M3: the system windows fail and nothing is left: back to the canvas at runtime, saved and audited, with the log line', async () => {
    const t = setup();
    t.state.failOpen.add('system');
    await t.sw.request('system');
    expect(t.calls).toEqual(['save:system', 'audit:system', 'open:system', 'save:canvas', 'audit:canvas', 'open:canvas']);
    expect(t.logs).toContain('appearance: system mode failed to open; back to the canvas mode');
    expect(t.sw.mode).toBe('canvas');
    expect(t.state.saved).toBe('canvas');
    expect(t.quit).not.toHaveBeenCalled();
    expect(t.emitted.at(-1)).toBe('canvas');
  });

  it('M3: the canvas fallback fails too → the app quits (never alive without a window)', async () => {
    const t = setup();
    t.state.failOpen.add('system');
    t.state.failOpen.add('canvas');
    await t.sw.request('system');
    expect(t.quit).toHaveBeenCalledTimes(1);
  });

  it('M3: a failed switch that left a window to act from keeps it; the same choice again retries', async () => {
    const t = setup();
    t.windows.setMode.mockImplementationOnce(async (m) => {
      t.calls.push(`open:${m}`);
      throw new Error('half open');
    });
    await t.sw.request('system');
    expect(t.calls).toEqual(['save:system', 'audit:system', 'open:system']);
    expect(t.sw.mode).toBe('system');
    await t.sw.request('system');
    expect(t.windows.setMode).toHaveBeenCalledTimes(2);
    expect(t.calls.at(-1)).toBe('open:system');
  });

  it('M3: ensureWindows (second instance) retries the saved mode when no window is left; false (nothing to do) when healthy', async () => {
    const t = setup({ initial: 'system' });
    expect(t.sw.ensureWindows()).toBe(false);
    t.state.main = false;
    expect(t.sw.ensureWindows()).toBe(true);
    await vi.waitFor(() => expect(t.windows.setMode).toHaveBeenCalledWith('system', true));
    expect(t.calls).not.toContain('save:system');
  });

  it('round 2: ensureWindows forces the manager to reopen (a missing window is not always a "broken" manager)', async () => {
    const t = setup({ initial: 'system' });
    t.state.main = false;
    expect(t.sw.ensureWindows()).toBe(true);
    await vi.waitFor(() => expect(t.windows.setMode).toHaveBeenCalledWith('system', true));
    // a user switch does not force
    await t.sw.request('canvas');
    expect(t.windows.setMode).toHaveBeenLastCalledWith('canvas', false);
  });

  it('round 2: a refusal box that throws never aborts the pump, loses the pending switch or escapes unhandled', async () => {
    const t = setup({ training: true });
    let fail!: (e: Error) => void;
    // the refusal box rejects (after a moment); a request made meanwhile waits in the slot
    const refusals: Promise<void>[] = [];
    const sw2 = new ModeSwitcher({
      initial: 'canvas',
      save: async (m) => void t.calls.push(`save:${m}`),
      windows: t.windows,
      isTraining: () => t.state.training,
      isQuitting: () => false,
      refuseWhileTraining: () => {
        const p = new Promise<void>((_r, j) => (fail = j));
        refusals.push(p);
        return p;
      },
      audit: (m) => t.calls.push(`audit:${m}`),
      emitAppearance: () => {},
      quit: t.quit,
      log: (m) => t.logs.push(m),
    });
    const a = sw2.request('system');
    await vi.waitFor(() => expect(refusals).toHaveLength(1));
    t.state.training = false;
    const b = sw2.request('system');
    fail(new Error('box failed'));
    await expect(a).resolves.toBeUndefined();
    await b;
    expect(t.calls).toEqual(['save:system', 'audit:system', 'open:system']);
    expect(sw2.mode).toBe('system');
    expect(t.logs).toContain('appearance: switch failed');
  });

  it('round 2: the dock crash fallback is recovery, not a user switch — it runs even while the wake word retrains (the training goes on in main)', async () => {
    const t = setup({ initial: 'system', training: true });
    await t.sw.fallBackToCanvas();
    expect(t.calls).toEqual(['save:canvas', 'audit:canvas', 'open:canvas']);
    expect(t.calls).not.toContain('refused');
    // a user switch during the training is still refused
    await t.sw.request('system');
    expect(t.calls.at(-1)).toBe('refused');
  });

  it('L1: the dock keeps crashing → back to the canvas mode (saved, audited)', async () => {
    const t = setup({ initial: 'system' });
    await t.sw.fallBackToCanvas();
    expect(t.calls).toEqual(['save:canvas', 'audit:canvas', 'open:canvas']);
    expect(t.logs).toContain('appearance: the dock keeps crashing; back to the canvas mode');
    expect(t.sw.mode).toBe('canvas');
  });

  it('a save that fails changes nothing (no audit, no windows); quitting refuses', async () => {
    const t = setup();
    t.state.failSave = true;
    await t.sw.request('system');
    expect(t.calls).toEqual(['save:system']);
    expect(t.sw.mode).toBe('canvas');
    expect(t.logs).toContain('appearance: change failed');
    t.state.failSave = false;
    t.state.quitting = true;
    await t.sw.request('system');
    expect(t.calls).toEqual(['save:system']);
  });
});
