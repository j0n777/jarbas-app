import { describe, expect, it } from 'vitest';
import { BrainRequest, ClientMessage, PROTOCOL_VERSION, ServerMessage, SessionEvent, SessionSpec } from '../src/index';

describe('protocol', () => {
  it('exposes protocol version 8', () => {
    expect(PROTOCOL_VERSION).toBe(9);
  });

  it('bounds resize_session cols (10..500) and rows (5..200) to integers', () => {
    const r = (cols: unknown, rows: unknown) => ClientMessage.safeParse({ type: 'resize_session', reqId: 'r1', sessionId: 's', cols, rows }).success;
    expect(r(80, 24)).toBe(true);
    expect(r(10, 5)).toBe(true);
    expect(r(500, 200)).toBe(true);
    expect(r(9, 24)).toBe(false);
    expect(r(501, 24)).toBe(false);
    expect(r(80, 4)).toBe(false);
    expect(r(80, 201)).toBe(false);
    expect(r(80.5, 24)).toBe(false);
    expect(r('80', 24)).toBe(false);
  });

  it('accepts pair_request and only 6-digit pair_confirm codes', () => {
    expect(ClientMessage.safeParse({ type: 'pair_request', reqId: 'r1' }).success).toBe(true);
    const c = (code: unknown) => ClientMessage.safeParse({ type: 'pair_confirm', reqId: 'r1', code }).success;
    expect(c('012345')).toBe(true);
    expect(c('12345')).toBe(false);
    expect(c('1234567')).toBe(false);
    expect(c('12345a')).toBe(false);
    expect(c(' 12345')).toBe(false);
    expect(c('123456\n')).toBe(false);
    expect(c(123456)).toBe(false);
  });

  it('rejects send_keys with empty data', () => {
    expect(ClientMessage.safeParse({ type: 'send_keys', reqId: 'r1', sessionId: 's', data: '' }).success).toBe(false);
    expect(ClientMessage.safeParse({ type: 'send_keys', reqId: 'r1', sessionId: 's', data: '\r' }).success).toBe(true);
  });

  it('rejects set_rules with more than 100 commands', () => {
    const cmds = (n: number) => Array.from({ length: n }, (_, i) => `cmd ${i}`);
    expect(ClientMessage.safeParse({ type: 'set_rules', reqId: 'r1', projectRoot: '/p', allowCommands: cmds(101) }).success).toBe(false);
    expect(ClientMessage.safeParse({ type: 'set_rules', reqId: 'r1', projectRoot: '/p', allowCommands: cmds(100) }).success).toBe(true);
  });

  it('parses a valid spawn_session message', () => {
    const msg = ClientMessage.parse({
      type: 'spawn_session',
      reqId: 'r1',
      spec: { kind: 'pty', preset: 'shell', projectRoot: 'C:/proj', title: 'Shell' },
    });
    expect(msg.type).toBe('spawn_session');
  });

  it('rejects unknown message types', () => {
    expect(ClientMessage.safeParse({ type: 'rm_rf', reqId: 'r1' }).success).toBe(false);
  });

  it('rejects presets with path characters', () => {
    const r = SessionSpec.safeParse({ kind: 'pty', preset: '../evil', projectRoot: '/p', title: 't' });
    expect(r.success).toBe(false);
  });

  it('does not let clients choose the brain role', () => {
    const msg = ClientMessage.parse({
      type: 'spawn_session',
      reqId: 'r1',
      spec: { kind: 'claude', preset: 'default', projectRoot: '/p', title: 't', role: 'brain' },
    });
    if (msg.type !== 'spawn_session') throw new Error('wrong type');
    expect('role' in msg.spec).toBe(false);
  });

  it('defaults replay limit to 1000', () => {
    const msg = ClientMessage.parse({ type: 'replay', reqId: 'r1', sinceSeq: 0 });
    if (msg.type !== 'replay') throw new Error('wrong type');
    expect(msg.limit).toBe(1000);
  });

  it('validates session events', () => {
    expect(SessionEvent.safeParse({ type: 'status', status: 'running' }).success).toBe(true);
    expect(SessionEvent.safeParse({ type: 'status', status: 'flying' }).success).toBe(false);
  });

  it('accepts permission_resolved decided by the system', () => {
    const base = { type: 'permission_resolved', requestId: 'p1', decision: { behavior: 'deny', message: 'orphaned' } };
    expect(SessionEvent.safeParse({ ...base, decidedBy: 'system' }).success).toBe(true);
    expect(SessionEvent.safeParse({ ...base, decidedBy: 'adapter' }).success).toBe(false);
  });

  describe('brain messages', () => {
    it('validates brain_say, brain_stop, brain_confirm and list_brain_requests', () => {
      expect(ClientMessage.safeParse({ type: 'brain_say', reqId: 'r', text: 'oi' }).success).toBe(true);
      expect(ClientMessage.safeParse({ type: 'brain_say', reqId: 'r', text: '' }).success).toBe(false);
      expect(ClientMessage.safeParse({ type: 'brain_say', reqId: 'r', text: 'x'.repeat(20_001) }).success).toBe(false);
      expect(ClientMessage.safeParse({ type: 'brain_say', reqId: 'r', text: 'x'.repeat(20_000) }).success).toBe(true);
      expect(ClientMessage.safeParse({ type: 'brain_stop', reqId: 'r' }).success).toBe(true);
      expect(ClientMessage.safeParse({ type: 'brain_confirm', reqId: 'r', requestId: 'q', approve: true }).success).toBe(true);
      expect(ClientMessage.safeParse({ type: 'brain_confirm', reqId: 'r', requestId: 'q' }).success).toBe(false);
      expect(ClientMessage.safeParse({ type: 'list_brain_requests', reqId: 'r' }).success).toBe(true);
      expect(ClientMessage.safeParse({ type: 'brain_reset', reqId: 'r' }).success).toBe(true);
      expect(ClientMessage.safeParse({ type: 'brain_reset' }).success).toBe(false);
    });

    const request = { id: 'a', action: 'send_to_session', sessionId: 's', summary: 'faz algo', createdAt: 1, expiresAt: 2 };
    it('validates BrainRequest', () => {
      expect(BrainRequest.safeParse(request).success).toBe(true);
      expect(BrainRequest.safeParse({ ...request, action: 'send_keys' }).success).toBe(false);
      expect(BrainRequest.safeParse({ ...request, summary: 'x'.repeat(1000) }).success).toBe(true);
      expect(BrainRequest.safeParse({ ...request, summary: 'x'.repeat(1001) }).success).toBe(false);
    });

    it('accepts spawn_session requests without a session id, but requires one for session actions', () => {
      const spawn = { id: 'a', action: 'spawn_session', summary: 'criar', createdAt: 1, expiresAt: 2 };
      expect(BrainRequest.safeParse(spawn).success).toBe(true);
      expect(BrainRequest.safeParse({ ...spawn, sessionId: 's' }).success).toBe(false);
      const { sessionId: _s, ...noSession } = request;
      expect(BrainRequest.safeParse(noSession).success).toBe(false);
      expect(BrainRequest.safeParse({ ...noSession, action: 'stop_session' }).success).toBe(false);
    });

    it('bounds ids, timestamps and pushed text', () => {
      expect(ClientMessage.safeParse({ type: 'brain_confirm', reqId: 'r', requestId: '', approve: true }).success).toBe(false);
      expect(ClientMessage.safeParse({ type: 'brain_confirm', reqId: 'r', requestId: 'q'.repeat(201), approve: true }).success).toBe(false);
      expect(ClientMessage.safeParse({ type: 'brain_confirm', reqId: 'r', requestId: 'q'.repeat(200), approve: true }).success).toBe(true);
      expect(BrainRequest.safeParse({ ...request, id: 'x'.repeat(201) }).success).toBe(false);
      expect(BrainRequest.safeParse({ ...request, sessionId: 'x'.repeat(201) }).success).toBe(false);
      expect(BrainRequest.safeParse({ ...request, createdAt: -1 }).success).toBe(false);
      expect(BrainRequest.safeParse({ ...request, expiresAt: 1.5 }).success).toBe(false);
      expect(ServerMessage.safeParse({ type: 'brain_status', status: 'error', detail: 'x'.repeat(2001) }).success).toBe(false);
      expect(ServerMessage.safeParse({ type: 'brain_message', text: 'x'.repeat(100_001), final: true }).success).toBe(false);
    });

    it('validates brain server pushes', () => {
      expect(ServerMessage.safeParse({ type: 'brain_message', text: 'oi', final: false }).success).toBe(true);
      expect(ServerMessage.safeParse({ type: 'brain_request', request }).success).toBe(true);
      expect(ServerMessage.safeParse({ type: 'brain_request_resolved', requestId: 'a', approved: false, by: 'timeout' }).success).toBe(true);
      expect(ServerMessage.safeParse({ type: 'brain_request_resolved', requestId: 'a', approved: false, by: 'brain' }).success).toBe(false);
      expect(ServerMessage.safeParse({ type: 'brain_status', status: 'thinking' }).success).toBe(true);
      expect(ServerMessage.safeParse({ type: 'brain_status', status: 'error', detail: 'x' }).success).toBe(true);
      expect(ServerMessage.safeParse({ type: 'brain_status', status: 'busy' }).success).toBe(false);
    });

    it('validates brain_tool (tool name used by the brain, bounded)', () => {
      expect(ServerMessage.safeParse({ type: 'brain_tool', name: 'mcp__jarbas__read_session' }).success).toBe(true);
      expect(ServerMessage.safeParse({ type: 'brain_tool', name: 'x'.repeat(128) }).success).toBe(true);
      expect(ServerMessage.safeParse({ type: 'brain_tool', name: 'x'.repeat(129) }).success).toBe(false);
      expect(ServerMessage.safeParse({ type: 'brain_tool', name: '' }).success).toBe(false);
      expect(ServerMessage.safeParse({ type: 'brain_tool' }).success).toBe(false);
    });
  });
});
