import { describe, expect, it } from 'vitest';
import {
  BRIDGE_TEXT_MAX,
  BridgesState,
  BridgeWait,
  BridgeWaits,
  ClientMessage,
  HERMES_PROFILE_ID_RE,
  HERMES_SESSION_ID_RE,
  HermesAskResult,
  ServerMessage,
} from '../src/index';

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) => s.safeParse(v).success;
const wait = { id: 'w1', bridge: 'hermes', target: 'trabalho', origin: 'user', state: 'waiting', startedAt: 1, limitMs: 80_000 };

describe('bridge protocol', () => {
  it('ids never start with "-" (they can never be read as flags)', () => {
    expect(HERMES_SESSION_ID_RE.test('20261105_143012_ab12cd')).toBe(true);
    for (const bad of ['-abc', '--yolo', 'ab', 'a b c', 'a'.repeat(81), '']) expect(HERMES_SESSION_ID_RE.test(bad), bad).toBe(false);
    expect(HERMES_PROFILE_ID_RE.test('work-bot')).toBe(true);
    expect(HERMES_PROFILE_ID_RE.test('-p')).toBe(false);
  });

  it('BridgeWait is strict: nothing but codes and ids', () => {
    expect(ok(BridgeWait, wait)).toBe(true);
    expect(ok(BridgeWait, { ...wait, text: 'x' })).toBe(false);
    expect(ok(BridgeWait, { ...wait, state: 'gone' })).toBe(false);
    expect(ok(BridgeWaits, { waits: [wait] })).toBe(true);
    expect(ok(ServerMessage, { type: 'bridge_wait', wait })).toBe(true);
  });

  it('result shapes', () => {
    expect(ok(BridgesState, { hermes: { available: false, reason: 'x' } })).toBe(true);
    expect(ok(HermesAskResult, { reply: 'oi', continued: true, sessionId: 'abc123' })).toBe(true);
    expect(ok(HermesAskResult, { reply: 'x'.repeat(8001), continued: false })).toBe(false);
  });

  it('the six client requests parse, strictly, with the text cap at 4000', () => {
    const base = { reqId: '1' };
    for (const m of [
      { type: 'bridges_state' },
      { type: 'bridge_waits' },
      { type: 'bridge_cancel', id: 'w1' },
      { type: 'hermes_profiles' },
      { type: 'hermes_sessions', profile: 'trabalho', limit: 30 },
      { type: 'hermes_ask', profile: 'trabalho', text: 'linha 1\nlinha 2', sessao: 'anterior' },
    ]) {
      expect(ok(ClientMessage, { ...base, ...m }), m.type).toBe(true);
      expect(ok(ClientMessage, { ...base, ...m, extra: 1 }), m.type).toBe(false);
    }
    expect(BRIDGE_TEXT_MAX).toBe(4000);
    const ask = { ...base, type: 'hermes_ask', profile: 'trabalho' };
    expect(ok(ClientMessage, { ...ask, text: 'x'.repeat(4000) })).toBe(true);
    expect(ok(ClientMessage, { ...ask, text: 'x'.repeat(4001) })).toBe(false);
    expect(ok(ClientMessage, { ...ask, profile: '-p', text: 'oi' })).toBe(false);
    expect(ok(ClientMessage, { ...base, type: 'hermes_sessions', profile: 'trabalho', limit: 31 })).toBe(false);
  });
});
