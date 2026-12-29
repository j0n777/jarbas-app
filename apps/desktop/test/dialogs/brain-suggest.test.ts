import { describe, expect, it } from 'vitest';
import { isLocalAddress, missingForUse, suggestModel } from '../../src/renderer/brain/suggest';

describe('suggestModel: only ever a model the provider really listed', () => {
  it('nothing listed, nothing suggested', () => {
    expect(suggestModel('openai', [])).toBeUndefined();
    expect(suggestModel('openrouter', [])).toBeUndefined();
  });
  it('OpenRouter prefers a Claude Sonnet, then a GPT, by availability', () => {
    expect(suggestModel('openrouter', ['a/zzz', 'openai/gpt-4o', 'anthropic/claude-sonnet-4'])).toBe('anthropic/claude-sonnet-4');
    expect(suggestModel('openrouter', ['a/zzz', 'openai/gpt-4o'])).toBe('openai/gpt-4o');
    expect(suggestModel('openrouter', ['a/zzz', 'b/yyy'])).toBe('a/zzz');
  });
  it('any other provider: the first it lists', () => {
    expect(suggestModel('openai', ['gpt-x', 'gpt-y'])).toBe('gpt-x');
    expect(suggestModel('custom', ['llama3'])).toBe('llama3');
  });
});

describe('missingForUse mirrors the daemon', () => {
  it('names what is missing, address first for Personalizado, then model, then key', () => {
    expect(missingForUse('custom', { model: '', keySet: false, customUrl: '' })).toBe('endereço');
    expect(missingForUse('openai', { model: '  ', keySet: true, customUrl: '' })).toBe('modelo');
    expect(missingForUse('openai', { model: 'gpt-x', keySet: false, customUrl: '' })).toBe('chave');
    expect(missingForUse('openai', { model: 'gpt-x', keySet: true, customUrl: '' })).toBeUndefined();
  });
  it('a Personalizado on the own computer needs no key', () => {
    expect(isLocalAddress('http://localhost:11434/v1')).toBe(true);
    expect(isLocalAddress('http://127.0.0.1/v1')).toBe(true);
    expect(isLocalAddress('https://exemplo.com/v1')).toBe(false);
    expect(isLocalAddress('http://localhost.evil.com/v1')).toBe(false);
    expect(missingForUse('custom', { model: 'llama3', keySet: false, customUrl: 'http://localhost:11434/v1' })).toBeUndefined();
    expect(missingForUse('custom', { model: 'llama3', keySet: false, customUrl: 'https://exemplo.com/v1' })).toBe('chave');
  });
});
