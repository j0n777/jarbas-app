import { describe, expect, it } from 'vitest';
import {
  ACTIVE_INTERVAL_MS,
  ARRIVE_AFTER_MS,
  DEEP_IDLE_AFTER_MS,
  DEEP_IDLE_INTERVAL_MS,
  GESTURE_COOLDOWN_MS,
  GESTURE_HOLD_MS,
  GestureDebouncer,
  IDLE_INTERVAL_MS,
  LEAVE_AFTER_MS,
  PresenceTracker,
  framePolicy,
} from '../../src/vision/logic';

/** Feeds `face` every `step` ms from `from` to `to` (inclusive) and returns every event. */
function run(p: PresenceTracker, face: boolean, from: number, to: number, step = 500) {
  const out: ReturnType<PresenceTracker['update']> = [];
  for (let t = from; t <= to; t += step) out.push(...p.update(face, t));
  return out;
}

describe('presence with hysteresis', () => {
  it('arrives only after the face is seen continuously for 3 s', () => {
    const p = new PresenceTracker();
    expect(run(p, true, 0, ARRIVE_AFTER_MS - 500)).toEqual([]);
    expect(p.present).toBe(false);
    expect(p.update(true, ARRIVE_AFTER_MS)).toEqual([{ kind: 'chegou', ts: ARRIVE_AFTER_MS }]);
    expect(p.present).toBe(true);
    // never twice
    expect(p.update(true, ARRIVE_AFTER_MS + 500)).toEqual([]);
  });

  it('a face that comes and goes (gaps over 1.5 s) never arrives', () => {
    const p = new PresenceTracker();
    const events = [];
    for (let t = 0; t < 60_000; t += 2_000) {
      events.push(...p.update(true, t));
      events.push(...p.update(false, t + 1_000));
      events.push(...p.update(false, t + 1_900));
    }
    expect(events).toEqual([]);
  });

  it('a one-frame miss does not break the arrival run', () => {
    const p = new PresenceTracker();
    p.update(true, 0);
    p.update(true, 500);
    p.update(false, 1_000); // a blink of the detector
    p.update(true, 1_500);
    p.update(true, 2_000);
    expect(p.update(true, 3_000)).toEqual([{ kind: 'chegou', ts: 3_000 }]);
  });

  it('leaves only after 45 s without a face, and a short absence keeps the presence', () => {
    const p = new PresenceTracker();
    run(p, true, 0, 4_000);
    expect(p.present).toBe(true);
    // 44 s away: still present
    expect(run(p, false, 4_500, 4_000 + LEAVE_AFTER_MS - 1_000)).toEqual([]);
    expect(p.present).toBe(true);
    // back before the limit: nothing happens, the clock restarts
    const back = 4_000 + LEAVE_AFTER_MS - 500;
    expect(p.update(true, back)).toEqual([]);
    expect(run(p, false, back + 500, back + LEAVE_AFTER_MS - 500)).toEqual([]);
    expect(p.present).toBe(true);
  });

  it('emits saiu once, stamped with the last time the face was seen', () => {
    const p = new PresenceTracker();
    run(p, true, 0, 10_000);
    const out = run(p, false, 10_500, 10_000 + LEAVE_AFTER_MS + 2_000);
    expect(out).toEqual([{ kind: 'saiu', ts: 10_000 }]);
    expect(p.present).toBe(false);
  });

  it('chegou carries how long the user was away (from the last time they were seen); unknown when never seen', () => {
    const first = new PresenceTracker();
    expect(run(first, true, 0, 3_000)).toEqual([{ kind: 'chegou', ts: 3_000 }]);
    const p = new PresenceTracker();
    run(p, true, 0, 10_000);
    run(p, false, 10_500, 10_000 + LEAVE_AFTER_MS);
    const back = 10_000 + 5 * 3_600_000;
    const ev = run(p, true, back, back + ARRIVE_AFTER_MS);
    expect(ev).toEqual([{ kind: 'chegou', awayMs: 5 * 3_600_000, ts: back + ARRIVE_AFTER_MS }]);
  });

  it('a persisted lastSeenAt makes the first arrival after a restart measurable', () => {
    const p = new PresenceTracker(1_000);
    const ev = run(p, true, 8 * 3_600_000, 8 * 3_600_000 + ARRIVE_AFTER_MS);
    expect(ev).toEqual([{ kind: 'chegou', awayMs: 8 * 3_600_000 - 1_000, ts: 8 * 3_600_000 + ARRIVE_AFTER_MS }]);
  });
});

describe('gesture debounce', () => {
  const thumb = { label: 'Thumb_Up', score: 0.9 };
  /** Feeds the same sample every 100 ms from 0 to `to`; returns the accepted gestures with their time. */
  function feed(d: GestureDebouncer, sample: { label?: string; score?: number } | undefined, face: boolean, from: number, to: number) {
    const out: { t: number; gesture: string }[] = [];
    for (let t = from; t <= to; t += 100) {
      const r = d.update(sample, face, t);
      if (r) out.push({ t, gesture: r.gesture });
    }
    return out;
  }

  it('counts only after the same label persisted 700 ms', () => {
    const d = new GestureDebouncer();
    expect(feed(d, thumb, true, 0, GESTURE_HOLD_MS - 100)).toEqual([]);
    expect(d.update(thumb, true, GESTURE_HOLD_MS)).toEqual({ gesture: 'Thumb_Up', score: 0.9 });
  });

  it('a label change or a score under 0.7 restarts the count', () => {
    const d = new GestureDebouncer();
    feed(d, thumb, true, 0, 500);
    expect(d.update({ label: 'Open_Palm', score: 0.95 }, true, 600)).toBeUndefined();
    expect(feed(d, { label: 'Open_Palm', score: 0.95 }, true, 700, 1_200)).toEqual([]);
    const e = new GestureDebouncer();
    feed(e, thumb, true, 0, 500);
    e.update({ label: 'Thumb_Up', score: 0.69 }, true, 600);
    expect(feed(e, thumb, true, 700, 1_300)).toEqual([]);
    expect(feed(e, thumb, true, 1_400, 1_500)).toEqual([{ t: 1_400, gesture: 'Thumb_Up' }]);
  });

  it('cooldown of 1.5 s after an accepted gesture, and a held gesture does not repeat', () => {
    const d = new GestureDebouncer();
    expect(feed(d, thumb, true, 0, 5_000)).toEqual([{ t: GESTURE_HOLD_MS, gesture: 'Thumb_Up' }]);
    // released, then shown again inside the cooldown: refused
    const released = 5_100;
    d.update(undefined, true, released);
    const accepted = GESTURE_HOLD_MS;
    const again = feed(d, thumb, true, released + 100, accepted + GESTURE_COOLDOWN_MS - 100);
    expect(again).toEqual([]);
  });

  it('after the cooldown a new, released-and-shown gesture counts again', () => {
    const d = new GestureDebouncer();
    feed(d, thumb, true, 0, GESTURE_HOLD_MS);
    d.update(undefined, true, 900);
    const res = feed(d, thumb, true, GESTURE_HOLD_MS + GESTURE_COOLDOWN_MS, GESTURE_HOLD_MS + GESTURE_COOLDOWN_MS + GESTURE_HOLD_MS);
    expect(res).toHaveLength(1);
  });

  it('no gesture while no face is present', () => {
    const d = new GestureDebouncer();
    expect(feed(d, thumb, false, 0, 10_000)).toEqual([]);
    // a face that vanishes mid-gesture drops the candidate
    const e = new GestureDebouncer();
    feed(e, thumb, true, 0, 500);
    e.update(thumb, false, 600);
    expect(feed(e, thumb, true, 700, 1_300)).toEqual([]);
  });

  it('gestures outside the three (Closed_Fist, Victory, None) never count', () => {
    const d = new GestureDebouncer();
    for (const label of ['Closed_Fist', 'Victory', 'ILoveYou', 'Thumb_Down', 'None']) expect(feed(d, { label, score: 0.99 }, true, 0, 3_000)).toEqual([]);
  });
});

describe('frame-rate policy', () => {
  it('face in view: ~10 FPS with the gesture recognizer', () => {
    expect(framePolicy(true, 0)).toEqual({ intervalMs: ACTIVE_INTERVAL_MS, gestures: true });
    expect(ACTIVE_INTERVAL_MS).toBe(100);
  });
  it('no face: ~2 FPS, face only', () => {
    expect(framePolicy(false, 1_000)).toEqual({ intervalMs: IDLE_INTERVAL_MS, gestures: false });
    expect(IDLE_INTERVAL_MS).toBe(500);
  });
  it('10 minutes without a face: 1 FPS, face only (the stream is kept)', () => {
    expect(framePolicy(false, DEEP_IDLE_AFTER_MS - 1)).toEqual({ intervalMs: IDLE_INTERVAL_MS, gestures: false });
    expect(framePolicy(false, DEEP_IDLE_AFTER_MS)).toEqual({ intervalMs: DEEP_IDLE_INTERVAL_MS, gestures: false });
  });
});

describe('faceX (the HUD core leans toward the user)', () => {
  it('a face in the middle is 0; on the camera\'s left half is the user\'s right (the image is not mirrored); steps of 0.05', async () => {
    const { faceX, LOOK_STEP } = await import('../../src/vision/logic');
    expect(faceX({ originX: 270, width: 100 }, 640)).toBe(0);
    expect(faceX({ originX: 0, width: 100 }, 640)).toBeCloseTo(0.85, 2);
    expect(faceX({ originX: 540, width: 100 }, 640)).toBeCloseTo(-0.85, 2);
    for (const o of [13, 77, 201, 333, 411, 507]) {
      const x = faceX({ originX: o, width: 60 }, 640)!;
      expect(Math.abs(x / LOOK_STEP - Math.round(x / LOOK_STEP))).toBeLessThan(1e-9);
      expect(x).toBeGreaterThanOrEqual(-1);
      expect(x).toBeLessThanOrEqual(1);
    }
  });
  it('an unusable box or width gives nothing', async () => {
    const { faceX } = await import('../../src/vision/logic');
    expect(faceX(undefined, 640)).toBeUndefined();
    expect(faceX({ originX: 10, width: 0 }, 640)).toBeUndefined();
    expect(faceX({ originX: Number.NaN, width: 10 }, 640)).toBeUndefined();
    expect(faceX({ originX: 10, width: 10 }, 0)).toBeUndefined();
  });
});
