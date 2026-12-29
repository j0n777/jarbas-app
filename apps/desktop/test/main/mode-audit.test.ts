import { describe, expect, it, vi } from 'vitest';
import { MODE_AUDIT_QUEUE_MAX, ModeAudit } from '../../src/main/windows/mode-audit';

const NO_CONNECTION = 'sem conexão com o Jarbas';

function setup() {
  const sent: string[] = [];
  const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
  const daemon = { connected: false, refuse: false };
  const audit = vi.fn(async (mode: 'canvas' | 'system') => {
    if (!daemon.connected) throw new Error(NO_CONNECTION);
    if (daemon.refuse) throw new TypeError('C:\\Users\\x\\segredo refused');
    sent.push(mode);
  });
  const q = new ModeAudit({ audit, log: (msg, extra) => logs.push({ msg, ...(extra ? { extra } : {}) }) });
  return { q, sent, logs, daemon, audit };
}

describe('ModeAudit (Task 8 amendment 10: an appearance_mode audit is never lost to NO_CONNECTION)', () => {
  it('connected: sent at once, in order', async () => {
    const t = setup();
    t.daemon.connected = true;
    await t.q.record('system');
    await t.q.record('canvas');
    expect(t.sent).toEqual(['system', 'canvas']);
  });

  it('not connected: queued and replayed in order when the daemon connects; nothing sent twice', async () => {
    const t = setup();
    await t.q.record('system');
    await t.q.record('canvas');
    expect(t.sent).toEqual([]);
    expect(t.q.pending).toBe(2);
    t.daemon.connected = true;
    await t.q.flush();
    expect(t.sent).toEqual(['system', 'canvas']);
    expect(t.q.pending).toBe(0);
    await t.q.flush();
    expect(t.sent).toEqual(['system', 'canvas']);
  });

  it('a refusal other than the connection is dropped and logged by its error name only (never the message)', async () => {
    const t = setup();
    t.daemon.connected = true;
    t.daemon.refuse = true;
    await t.q.record('system');
    expect(t.q.pending).toBe(0);
    expect(t.logs).toEqual([{ msg: 'appearance: audit refused by the daemon', extra: { error: 'TypeError' } }]);
    expect(JSON.stringify(t.logs)).not.toContain('segredo');
  });

  it('the queue is bounded (the oldest go first)', async () => {
    const t = setup();
    for (let i = 0; i < MODE_AUDIT_QUEUE_MAX + 5; i++) await t.q.record(i % 2 === 0 ? 'system' : 'canvas');
    expect(t.q.pending).toBe(MODE_AUDIT_QUEUE_MAX);
  });

  it('a flush while another runs waits for it and sends what was queued meanwhile once', async () => {
    const t = setup();
    t.daemon.connected = true;
    const a = t.q.record('system');
    const b = t.q.record('canvas');
    const c = t.q.flush();
    await Promise.all([a, b, c]);
    expect(t.sent).toEqual(['system', 'canvas']);
  });
});
