import { describe, expect, it } from 'vitest';
import { reapSession } from '../src/index';

function harness(members: number[]) {
  const signals: Array<[number, string]> = [];
  const listed: number[] = [];
  const deps = {
    os: 'darwin' as NodeJS.Platform,
    selfPid: 900,
    selfPpid: 901,
    list: async (sid: number) => {
      listed.push(sid);
      return members;
    },
    kill: (pid: number, sig: NodeJS.Signals) => {
      signals.push([pid, sig]);
    },
  };
  return { deps, signals, listed };
}

describe('reapSession', () => {
  it('is a no-op on win32', async () => {
    const h = harness([500, 501]);
    await reapSession(500, { hangup: true }, { ...h.deps, os: 'win32' });
    expect(h.listed).toEqual([]);
    expect(h.signals).toEqual([]);
  });

  it('ignores invalid pids and the daemon itself', async () => {
    const h = harness([2, 3]);
    for (const pid of [0, 1, -5, 900, 901]) await reapSession(pid, { hangup: true }, h.deps);
    expect(h.signals).toEqual([]);
  });

  it('natural exit with an empty session sends nothing', async () => {
    const h = harness([]);
    await reapSession(500, { hangup: false }, h.deps);
    expect(h.listed).toEqual([500]);
    expect(h.signals).toEqual([]);
  });

  it('natural exit aborts when the dead leader pid shows up again (recycled pid)', async () => {
    const h = harness([500, 777]);
    await reapSession(500, { hangup: false }, h.deps);
    expect(h.signals).toEqual([]);
  });

  it('aborts with no signals when the daemon is in that session', async () => {
    for (const daemon of [900, 901]) {
      for (const hangup of [true, false]) {
        const h = harness([600, daemon]);
        await reapSession(500, { hangup }, h.deps);
        expect(h.signals).toEqual([]);
      }
    }
  });

  it('natural exit: SIGKILLs members and the group, never SIGHUPs the leader', async () => {
    const h = harness([601, 602]);
    await reapSession(500, { hangup: false }, h.deps);
    expect(h.signals).toEqual([
      [601, 'SIGKILL'],
      [602, 'SIGKILL'],
      [-500, 'SIGKILL'],
    ]);
  });

  it('stop: hangs up the live leader after the guards, then SIGKILLs members and the group', async () => {
    const h = harness([500, 601]);
    await reapSession(500, { hangup: true }, h.deps);
    expect(h.signals).toEqual([
      [500, 'SIGHUP'],
      [500, 'SIGKILL'],
      [601, 'SIGKILL'],
      [-500, 'SIGKILL'],
    ]);
  });

  it('stop with an empty session list sends nothing (killTree stays authoritative)', async () => {
    const h = harness([]);
    await reapSession(500, { hangup: true }, h.deps);
    expect(h.signals).toEqual([]);
  });
});
