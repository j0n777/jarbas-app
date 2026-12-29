import { describe, expect, it } from 'vitest';
import { BRAIN_API_PROVIDERS, BrainSettings, BrainTestResult, ClientMessage, PROTOCOL_VERSION } from '../src';

const ok = (m: unknown) => ClientMessage.safeParse(m).success;

describe('brain provider messages', () => {
  it('get/set_brain_settings', () => {
    expect(ok({ type: 'get_brain_settings', reqId: 'r' })).toBe(true);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', provider: 'openrouter' })).toBe(true);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', provider: 'claude' })).toBe(true);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', apiModel: { provider: 'openai', model: 'gpt-x/y:free' } })).toBe(true);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', apiModel: { provider: 'openai', model: '' } })).toBe(true);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', customUrl: 'http://localhost:11434/v1' })).toBe(true);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', provider: 'gpt' })).toBe(false);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', apiModel: { provider: 'claude', model: 'x' } })).toBe(false);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', apiModel: { provider: 'openai', model: '--flag x' } })).toBe(false);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', customUrl: 'x'.repeat(2049) })).toBe(false);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', provider: 'openai', extra: 1 })).toBe(false);
  });

  it('set_brain_settings carries the local profile (compact or full only)', () => {
    expect(ok({ type: 'set_brain_settings', reqId: 'r', profile: 'compact' })).toBe(true);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', profile: 'full' })).toBe(true);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', profile: 'tiny' })).toBe(false);
    expect(ok({ type: 'set_brain_settings', reqId: 'r', profile: null })).toBe(false);
    const base = { provider: 'claude', apis: [], customUrl: '' };
    expect(BrainSettings.safeParse({ ...base, profile: 'compact', profileAuto: true }).success).toBe(true);
    expect(BrainSettings.safeParse({ ...base, profile: 'huge' }).success).toBe(false);
  });

  it('brain_set_key: printable ASCII, bounded, empty clears, claude has no key', () => {
    expect(ok({ type: 'brain_set_key', reqId: 'r', provider: 'openai', value: 'sk-abc_123.XYZ' })).toBe(true);
    expect(ok({ type: 'brain_set_key', reqId: 'r', provider: 'openai', value: '' })).toBe(true);
    for (const value of [' sk-1', 'sk 1', 'sk-1\n', 'sk-é', 'x'.repeat(513)]) expect(ok({ type: 'brain_set_key', reqId: 'r', provider: 'openai', value })).toBe(false);
    expect(ok({ type: 'brain_set_key', reqId: 'r', provider: 'claude', value: 'k' })).toBe(false);
    expect(ok({ type: 'brain_set_key', reqId: 'r', provider: 'openai' })).toBe(false);
  });

  it('brain_test', () => {
    expect(ok({ type: 'brain_test', reqId: 'r', provider: 'custom' })).toBe(true);
    expect(ok({ type: 'brain_test', reqId: 'r', provider: 'claude' })).toBe(false);
    expect(ok({ type: 'brain_test', reqId: 'r', provider: 'custom', value: 'k' })).toBe(false);
  });
});

describe('brain provider views carry no secret', () => {
  it('BrainSettings only says whether a key is set', () => {
    const base = { provider: 'openai', customUrl: '', apis: [{ provider: 'openai', model: 'm', keySet: true }] };
    expect(BrainSettings.safeParse(base).success).toBe(true);
    expect(BrainSettings.safeParse({ ...base, apis: [{ provider: 'openai', model: 'm', keySet: true, apiKey: 'sk-1' }] }).success).toBe(false);
    expect(BrainSettings.safeParse({ ...base, apiKey: 'sk-1' }).success).toBe(false);
  });

  it('BrainTestResult is bounded and strict', () => {
    expect(BrainTestResult.safeParse({ ok: true, models: ['a'], modelKnown: true, toolsSupported: false }).success).toBe(true);
    expect(BrainTestResult.safeParse({ ok: true, models: Array(201).fill('a'), modelKnown: true }).success).toBe(false);
    expect(BrainTestResult.safeParse({ ok: true, models: [], modelKnown: true, key: 'x' }).success).toBe(false);
  });

  it('presets: fixed https endpoints, the custom one is typed by the user, opencode Go needs the session header', () => {
    for (const [id, p] of Object.entries(BRAIN_API_PROVIDERS)) {
      if (id === 'custom') expect(p.baseUrl).toBeNull();
      else expect(p.baseUrl).toMatch(/^https:\/\//);
    }
    expect(BRAIN_API_PROVIDERS['opencode-go'].sessionHeader).toBe('x-opencode-session');
    expect(PROTOCOL_VERSION).toBe(9);
  });
});
