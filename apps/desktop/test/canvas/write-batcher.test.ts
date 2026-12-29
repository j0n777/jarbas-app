import { describe, expect, it } from 'vitest';
import { DROPPED_NOTICE, createWriteBatcher } from '../../src/renderer/canvas/write-batcher';

/** A fake requestAnimationFrame: frames run only when the test says so. */
function frames() {
  let queue: (() => void)[] = [];
  return {
    schedule: (cb: () => void) => {
      queue.push(cb);
      return () => {
        queue = queue.filter((c) => c !== cb);
      };
    },
    run() {
      const q = queue;
      queue = [];
      for (const cb of q) cb();
    },
    get count() {
      return queue.length;
    },
  };
}

/** A fake xterm write: records data; completion (the parse callback) is manual unless auto. */
function sink(auto = true) {
  const writes: string[] = [];
  let pending: (() => void)[] = [];
  return {
    writes,
    write: (data: string, done: () => void) => {
      writes.push(data);
      if (auto) done();
      else pending.push(done);
    },
    finish() {
      const p = pending;
      pending = [];
      for (const d of p) d();
    },
  };
}

describe('write batcher', () => {
  it('never writes synchronously: everything pushed in a frame is one write', () => {
    const f = frames();
    const s = sink();
    const b = createWriteBatcher({ write: s.write, schedule: f.schedule });
    b.push('a');
    b.push('b');
    b.push('c');
    expect(s.writes).toEqual([]);
    expect(f.count).toBe(1);
    f.run();
    expect(s.writes).toEqual(['abc']);
    expect(f.count).toBe(0);
  });

  it('caps each frame at maxChunk and continues on the next frames', () => {
    const f = frames();
    const s = sink();
    const b = createWriteBatcher({ write: s.write, schedule: f.schedule, maxChunk: 4 });
    b.push('0123456789');
    f.run();
    expect(s.writes).toEqual(['0123']);
    f.run();
    f.run();
    expect(s.writes).toEqual(['0123', '4567', '89']);
    expect(b.pendingUnits()).toBe(0);
    expect(f.count).toBe(0);
  });

  it('waits for the terminal to finish parsing before the next write (flow control)', () => {
    const f = frames();
    const s = sink(false);
    const b = createWriteBatcher({ write: s.write, schedule: f.schedule, maxChunk: 2 });
    b.push('abcd');
    f.run();
    expect(s.writes).toEqual(['ab']);
    // no completion yet: no new frame is even requested
    expect(f.count).toBe(0);
    b.push('ef');
    expect(f.count).toBe(0);
    s.finish();
    expect(f.count).toBe(1);
    f.run();
    expect(s.writes).toEqual(['ab', 'cd']);
  });

  it('does not split a surrogate pair across writes', () => {
    const f = frames();
    const s = sink();
    const b = createWriteBatcher({ write: s.write, schedule: f.schedule, maxChunk: 2 });
    b.push('a😀b'); // a, \uD83D, \uDE00, b
    f.run();
    f.run();
    f.run();
    expect(s.writes.join('')).toBe('a😀b');
    for (const w of s.writes) {
      const last = w.charCodeAt(w.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
  });

  it('bounds the pending text: the oldest is dropped and a notice is written once', () => {
    const f = frames();
    const s = sink();
    const b = createWriteBatcher({ write: s.write, schedule: f.schedule, maxChunk: 1000, maxPending: 10 });
    b.push('0123456789');
    b.push('abcde');
    expect(b.pendingUnits()).toBeLessThanOrEqual(10 + DROPPED_NOTICE.length);
    f.run();
    expect(s.writes[0]).toBe(`${DROPPED_NOTICE}56789abcde`);
  });

  it('handles a huge burst without one giant write', () => {
    const f = frames();
    const s = sink();
    const b = createWriteBatcher({ write: s.write, schedule: f.schedule, maxChunk: 64 * 1024 });
    for (let i = 0; i < 1000; i++) b.push('x'.repeat(1024));
    f.run();
    expect(s.writes).toHaveLength(1);
    expect(s.writes[0]!.length).toBe(64 * 1024);
  });

  it('dispose cancels the frame and ignores late completions', () => {
    const f = frames();
    const s = sink(false);
    const b = createWriteBatcher({ write: s.write, schedule: f.schedule, maxChunk: 2 });
    b.push('abcd');
    f.run();
    b.dispose();
    s.finish();
    expect(f.count).toBe(0);
    b.push('zz');
    expect(f.count).toBe(0);
    expect(s.writes).toEqual(['ab']);
  });

  it('a throwing write does not wedge the batcher', () => {
    const f = frames();
    let n = 0;
    const b = createWriteBatcher({
      write: (_d, done) => {
        n++;
        if (n === 1) throw new Error('boom');
        done();
      },
      schedule: f.schedule,
      maxChunk: 2,
    });
    b.push('abcd');
    f.run();
    f.run();
    expect(n).toBe(2);
  });
});
