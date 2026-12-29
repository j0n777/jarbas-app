import { describe, expect, it, vi } from 'vitest';
import { createStop } from '../src/cli';

function setup(shutdown: () => Promise<void>, deadlineMs = 50) {
  const daemon = { shutdown: vi.fn(shutdown), cleanupSync: vi.fn() };
  const exits: number[] = [];
  const logs: string[] = [];
  let ready = true;
  const s = createStop({
    daemon: () => (ready ? daemon : undefined),
    exit: (c) => void exits.push(c),
    log: (msg) => void logs.push(msg),
    deadlineMs,
  });
  return { s, daemon, exits, logs, setReady: (v: boolean) => (ready = v) };
}

describe('createStop (the daemon exit path)', () => {
  it('a graceful shutdown exits with the requested code and leaves the cleanup to shutdown()', async () => {
    const t = setup(async () => {});
    t.s.stop(0);
    await vi.waitFor(() => expect(t.exits).toEqual([0]));
    expect(t.daemon.cleanupSync).not.toHaveBeenCalled();
    expect(t.logs).toEqual([]);
  });

  it('a second request while stopping is ignored', async () => {
    const t = setup(async () => {});
    t.s.stop(0);
    t.s.stop(1);
    await vi.waitFor(() => expect(t.exits).toEqual([0]));
    expect(t.daemon.shutdown).toHaveBeenCalledTimes(1);
  });

  it('a failing shutdown still drops the runtime file and the lock before exiting non-zero', async () => {
    const t = setup(async () => {
      throw new Error('boom');
    });
    t.s.stop(0);
    await vi.waitFor(() => expect(t.exits).toEqual([1]));
    expect(t.daemon.cleanupSync).toHaveBeenCalledTimes(1);
    expect(t.logs).toEqual(['shutdown failed']);
  });

  it('a shutdown that stalls past the deadline drops the runtime file and the lock, then exits 1', async () => {
    const t = setup(() => new Promise<void>(() => {}), 30);
    t.s.stop(0);
    await vi.waitFor(() => expect(t.exits).toEqual([1]));
    expect(t.daemon.cleanupSync).toHaveBeenCalledTimes(1);
    expect(t.logs).toEqual(['shutdown timed out']);
  });

  it('a request before the daemon exists is remembered and not acted on', () => {
    const t = setup(async () => {});
    t.setReady(false);
    t.s.stop(2);
    t.s.stop(0);
    expect(t.s.pending()).toBe(2);
    expect(t.daemon.shutdown).not.toHaveBeenCalled();
    expect(t.exits).toEqual([]);
  });
});
