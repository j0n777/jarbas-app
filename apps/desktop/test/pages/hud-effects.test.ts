import { describe, expect, it } from 'vitest';
import { BOOT_MS, FREEZE_MS, IDLE_CAMERA, LOOK_STALE_MS, NO_EFFECTS, PULSE_GAP_MS, PULSE_MAX, PULSE_MS, PulseTracker, bootProgress, cameraLook, cameraPalm, easeOut, effectsPlan, frozenAt, leanOf, parallaxOffset } from '../../src/renderer/pages/hud/effects';
import { makeParticles, rng } from '../../src/renderer/pages/hud/fx';
import { appendTail, TAIL_KEEP } from '../../src/renderer/pages/hud/lines';
import { HudSounds, SOUNDS_KEY, SOUND_TONES, type AudioContextLike, loadSoundsPref, saveSoundsPref } from '../../src/renderer/pages/hud/sounds';

describe('Efeitos 3D levels', () => {
  it('desligado: nothing at all (static ring, no grid, particles, boot, pulses, camera or sounds)', () => {
    expect(effectsPlan('desligado', false)).toBe(NO_EFFECTS);
    expect(effectsPlan('desligado', true)).toBe(NO_EFFECTS);
    expect(Object.values(NO_EFFECTS).every((v) => v === false || v === 0)).toBe(true);
  });
  it('ligado: everything; leve: reduced (no boot, no parallax, fewer particles); reduced motion turns ligado into leve', () => {
    const full = effectsPlan('ligado', false);
    const light = effectsPlan('leve', false);
    expect(full).toMatchObject({ core3d: true, boot: true, pulses: true, grid: true, parallax: true, camera: true });
    expect(light).toMatchObject({ core3d: true, boot: false, parallax: false });
    expect(light.particles).toBeLessThan(full.particles);
    expect(light.particles).toBeGreaterThan(0);
    expect(effectsPlan('ligado', true)).toEqual(light);
  });
});

describe('boot sequence', () => {
  it('takes at most 2.5 s, the core first and the panels after it, in order; everything is 1 when it ends', () => {
    expect(BOOT_MS).toBeLessThanOrEqual(2500);
    const start = bootProgress(0);
    expect(start.done).toBe(false);
    expect(start.core).toBe(0);
    expect(start.panel(0, 4)).toBe(0);
    const mid = bootProgress(BOOT_MS * 0.6);
    expect(mid.core).toBe(1);
    expect(mid.panel(0, 4)).toBeGreaterThan(mid.panel(3, 4));
    const end = bootProgress(BOOT_MS);
    expect(end).toMatchObject({ done: true, core: 1 });
    expect(end.panel(3, 4)).toBe(1);
    expect(bootProgress(-50).core).toBe(0);
    // every panel is complete before the end, even the last one
    expect(bootProgress(BOOT_MS - 1).panel(3, 4)).toBeGreaterThan(0.95);
  });
  it('easeOut is monotonic in 0…1 and clamped', () => {
    expect(easeOut(0)).toBe(0);
    expect(easeOut(1)).toBe(1);
    expect(easeOut(0.5)).toBeGreaterThan(0.5);
    expect(easeOut(2)).toBe(1);
    expect(easeOut(-1)).toBe(0);
  });
});

describe('pulses core → session panel', () => {
  it('a status change pulses, the first sighting does not; the same status does not', () => {
    const p = new PulseTracker();
    expect(p.onStatus('s1', 'running', 0)).toBe(false);
    expect(p.onStatus('s1', 'running', 1000)).toBe(false);
    expect(p.onStatus('s1', 'waiting_user', 2000)).toBe(true);
    expect(p.live(2100)).toEqual([{ sessionId: 's1', t: 100 / PULSE_MS }]);
  });
  it('activity pulses, but a chatty session is limited to one per gap; pulses end after PULSE_MS; the list is capped', () => {
    const p = new PulseTracker();
    expect(p.onActivity('s1', 0)).toBe(true);
    expect(p.onActivity('s1', PULSE_GAP_MS - 1)).toBe(false);
    expect(p.onActivity('s1', PULSE_GAP_MS)).toBe(true);
    expect(p.live(PULSE_MS + 1)).toHaveLength(1);
    expect(p.live(PULSE_MS + PULSE_GAP_MS + 1)).toHaveLength(0);
    const q = new PulseTracker();
    for (let i = 0; i < PULSE_MAX + 5; i++) q.onActivity(`s${i}`, 0);
    expect(q.live(1)).toHaveLength(PULSE_MAX);
  });
  it('forget drops a session\'s pulses and its memory', () => {
    const p = new PulseTracker();
    p.onActivity('s1', 0);
    p.onStatus('s1', 'running', 0);
    p.forget('s1');
    expect(p.live(10)).toEqual([]);
    expect(p.onStatus('s1', 'done', 20)).toBe(false);
  });
});

describe('camera: lean toward the face, open palm freezes for 2 s', () => {
  it('lean follows the position, is clamped, and falls back to centre when stale', () => {
    let c = cameraLook(IDLE_CAMERA, 0.4, 1000);
    expect(leanOf(c, 1000)).toBe(0.4);
    expect(leanOf(c, 1000 + LOOK_STALE_MS)).toBe(0.4);
    expect(leanOf(c, 1000 + LOOK_STALE_MS + 1)).toBe(0);
    c = cameraLook(c, 7, 2000);
    expect(leanOf(c, 2000)).toBe(1);
    expect(leanOf(cameraLook(c, Number.NaN, 2100), 2100)).toBe(0);
    expect(leanOf(IDLE_CAMERA, 0)).toBe(0);
  });
  it('the palm freezes for FREEZE_MS (2 s) and then lets go', () => {
    expect(FREEZE_MS).toBe(2000);
    const c = cameraPalm(IDLE_CAMERA, 5000);
    expect(frozenAt(c, 5000)).toBe(true);
    expect(frozenAt(c, 5000 + FREEZE_MS - 1)).toBe(true);
    expect(frozenAt(c, 5000 + FREEZE_MS)).toBe(false);
    expect(frozenAt(IDLE_CAMERA, 0)).toBe(false);
  });
});

describe('background', () => {
  it('parallax: centre is no offset; far layers (small depth) move less; clamped', () => {
    expect(parallaxOffset({ x: 0.5, y: 0.5 }, 1)).toEqual({ x: 0, y: 0 });
    const near = parallaxOffset({ x: 1, y: 0 }, 1, 20);
    const far = parallaxOffset({ x: 1, y: 0 }, 0.25, 20);
    expect(near).toEqual({ x: 20, y: -20 });
    expect(far.x).toBeLessThan(near.x);
    expect(parallaxOffset({ x: 9, y: -9 }, 1, 20)).toEqual({ x: 20, y: -20 });
  });
  it('the particle field is deterministic and has the asked size', () => {
    expect(makeParticles(0)).toEqual([]);
    expect(makeParticles(5)).toHaveLength(5);
    expect(makeParticles(5)).toEqual(makeParticles(5));
    const r = rng(1);
    const v = Array.from({ length: 50 }, () => r());
    expect(v.every((x) => x >= 0 && x < 1)).toBe(true);
  });
});

describe('output tail', () => {
  it('keeps only the last TAIL_KEEP characters', () => {
    expect(appendTail('ab', 'cd')).toBe('abcd');
    const big = appendTail('x'.repeat(TAIL_KEEP), 'yz');
    expect(big).toHaveLength(TAIL_KEEP);
    expect(big.endsWith('yz')).toBe(true);
  });
});

describe('interface sounds: off by default, never without an AudioContext', () => {
  const fakeCtx = () => {
    const log = { oscillators: 0, started: 0, closed: 0 };
    const ctx: AudioContextLike = {
      currentTime: 0,
      destination: {},
      createOscillator: () => {
        log.oscillators++;
        return { type: '', frequency: { value: 0 }, connect() {}, start: () => void log.started++, stop() {} };
      },
      createGain: () => ({ gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} }),
      close: async () => void log.closed++,
    };
    return { ctx, log };
  };
  it('off by default: nothing plays and no context is even created', () => {
    let made = 0;
    const s = new HudSounds(() => (made++, fakeCtx().ctx));
    expect(s.enabled).toBe(false);
    expect(s.play('boot')).toBe(false);
    expect(made).toBe(0);
  });
  it('on: each kind schedules its tones; off again closes the context', () => {
    const { ctx, log } = fakeCtx();
    const s = new HudSounds(() => ctx);
    s.setEnabled(true);
    for (const kind of ['boot', 'pulse', 'confirm', 'error'] as const) expect(s.play(kind), kind).toBe(true);
    expect(log.started).toBe(Object.values(SOUND_TONES).reduce((n, t) => n + t.length, 0));
    s.setEnabled(false);
    expect(log.closed).toBe(1);
    expect(s.play('pulse')).toBe(false);
  });
  it('no AudioContext (jsdom, tests): nothing plays and nothing throws; the tones are quiet', () => {
    const s = new HudSounds(() => undefined, true);
    expect(s.play('boot')).toBe(false);
    for (const tones of Object.values(SOUND_TONES)) for (const t of tones) expect(t.gain).toBeLessThanOrEqual(0.06);
  });
  it('the toggle is remembered ("1" is on; anything else, or a broken storage, is off)', () => {
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
    expect(loadSoundsPref(store)).toBe(false);
    saveSoundsPref(true, store);
    expect(mem.get(SOUNDS_KEY)).toBe('1');
    expect(loadSoundsPref(store)).toBe(true);
    saveSoundsPref(false, store);
    expect(loadSoundsPref(store)).toBe(false);
    expect(loadSoundsPref({ getItem: () => { throw new Error('denied'); } })).toBe(false);
    expect(() => saveSoundsPref(true, { setItem: () => { throw new Error('denied'); } })).not.toThrow();
  });
});
