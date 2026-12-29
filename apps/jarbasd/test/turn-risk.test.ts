import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConversationRepo, MemoryRepo, Store } from '@jarbas/core';
import { afterEach, describe, expect, it } from 'vitest';
import { BrainHost } from '../src/brain-host';
import { ConversationService } from '../src/conversation-service';
import { BrainCredential } from '../src/mcp-route';
import { FakeBrain } from './helpers/fake-brain';

/** The router's high-risk flag travels with its own turn: only that turn ending (or being dropped) clears it. */

const local = (h: number, m = 0, d = 3) => new Date(2026, 9, d, h, m).getTime();
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const idle = (b: FakeBrain) => {
  b.emit({ type: 'text', text: 'ok', final: true });
  b.emit({ type: 'status', status: 'idle' });
};

describe('router risk flag is per turn', () => {
  const dirs: string[] = [];
  const hosts: BrainHost[] = [];
  afterEach(async () => {
    for (const h of hosts.splice(0)) await h.shutdown();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function setup(now: number) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-turnrisk-'));
    dirs.push(dataDir);
    let t = now;
    const store = Store.open(':memory:');
    const conversations = new ConversationRepo(store, { now: () => t });
    const memories = new MemoryRepo(store, { now: () => t });
    const brains: FakeBrain[] = [];
    let svc!: ConversationService;
    const host = new BrainHost({
      dataDir,
      createProvider: (cfg) => {
        const b = new FakeBrain(cfg);
        brains.push(b);
        return b;
      },
      credential: new BrainCredential(),
      mcpUrl: () => 'http://127.0.0.1:1/mcp',
      session: { get: () => conversations.brainSession(), set: (id) => void conversations.setBrainSession(id), clear: () => conversations.clearBrainSession() },
      broadcast: () => {},
      audit: () => {},
      onBrainGone: () => {},
      log: () => {},
      openingPack: () => svc.buildPack(),
    });
    hosts.push(host);
    svc = new ConversationService({ conversations, memories, host: () => host, drainNotices: () => [], broadcast: () => {}, audit: () => {}, log: () => {}, now: () => t, closingTimeoutMs: 5000 });
    return { svc, host, brains, setNow: (ms: number) => void (t = ms) };
  }

  it('a neighbouring turn ending does not clear it; its own end does', async () => {
    const s = setup(local(10));
    await s.svc.say('antes'); // T0 pending
    await s.svc.say('perigoso', 'typed', { risky: true });
    const b = s.brains[0]!;
    expect(s.host.riskRaised()).toBe(true);
    idle(b); // T0's result: the risky turn is still pending
    expect(s.host.riskRaised()).toBe(true);
    idle(b); // its own result
    expect(s.host.riskRaised()).toBe(false);
  });

  it('no flag unless the turn was flagged', async () => {
    const s = setup(local(10));
    await s.svc.say('normal');
    expect(s.host.riskRaised()).toBe(false);
  });

  it('(a) T0 ends while the risky R waits for the lock (a rotation): R still runs with the flag', async () => {
    const s = setup(local(3, 30));
    await s.svc.say('T0'); // pending on brain 0
    const b0 = s.brains[0]!;
    b0.sid = '2f0e3c1a-0b7d-4a8e-9a39-3f7a3c0d9b11';
    s.setNow(local(4, 5)); // the daily rotation is due: R waits for it (and for T0 to end)
    const r = s.svc.say('R', 'typed', { risky: true });
    await tick();
    expect(s.host.riskRaised()).toBe(false); // not delivered yet: nothing of the previous turns carries the flag
    idle(b0); // T0 ends while R is still waiting
    await r;
    expect(s.brains).toHaveLength(2);
    expect(s.brains[1]!.said.some((t) => t.endsWith('R'))).toBe(true);
    expect(s.host.riskRaised()).toBe(true); // R's tools see it
  });

  it('(b) R triggers the rotation and the brain restarts: the flag survives until R\'s own turn ends', async () => {
    const s = setup(local(3, 30));
    await s.svc.say('T0');
    const b0 = s.brains[0]!;
    b0.sid = '2f0e3c1a-0b7d-4a8e-9a39-3f7a3c0d9b11';
    idle(b0);
    s.setNow(local(4, 5));
    await s.svc.say('R', 'typed', { risky: true });
    expect(s.brains).toHaveLength(2);
    expect(s.host.riskRaised()).toBe(true);
    idle(s.brains[1]!);
    expect(s.host.riskRaised()).toBe(false);
  });

  it('a risky turn that could not be delivered leaves no flag behind', async () => {
    const s = setup(local(10));
    await s.svc.say('antes');
    s.brains[0]!.dieOnSay = { reason: 'write_failed', detail: 'x' };
    await s.svc.say('R', 'typed', { risky: true }).catch(() => {});
    await tick();
    expect(s.host.riskRaised()).toBe(false);
  });

  it('the brain going away ends its turns, and the flag with them', async () => {
    const s = setup(local(10));
    await s.svc.say('R', 'typed', { risky: true });
    expect(s.host.riskRaised()).toBe(true);
    await s.host.stop();
    expect(s.host.riskRaised()).toBe(false);
  });
});
