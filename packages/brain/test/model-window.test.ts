import { describe, expect, it } from 'vitest';
import { contextWindowForModel, DEFAULT_CONTEXT_WINDOW } from '../src/model-window';

describe('contextWindowForModel', () => {
  it('uses 1M for the [1m] variant, whatever the family', () => {
    expect(contextWindowForModel('claude-sonnet-4-5[1m]')).toBe(1_000_000);
    expect(contextWindowForModel('opus[1m]')).toBe(1_000_000);
    expect(contextWindowForModel('Opus[1M]')).toBe(1_000_000);
  });

  it('maps known id prefixes and aliases to their window', () => {
    expect(contextWindowForModel('claude-opus-4-1')).toBe(200_000);
    expect(contextWindowForModel('claude-3-5-haiku-20241022')).toBe(200_000);
    expect(contextWindowForModel('sonnet')).toBe(200_000);
  });

  it('falls back to the 200k default for unknown or missing ids', () => {
    expect(DEFAULT_CONTEXT_WINDOW).toBe(200_000);
    expect(contextWindowForModel(undefined)).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(contextWindowForModel('')).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(contextWindowForModel('some-other-model')).toBe(DEFAULT_CONTEXT_WINDOW);
  });

  it('an unknown id may get a smaller window (custom API models); known ids and a missing id do not', () => {
    expect(contextWindowForModel('llama3.2:3b', 32_000)).toBe(32_000);
    expect(contextWindowForModel('claude-opus-4-1', 32_000)).toBe(200_000);
    expect(contextWindowForModel('x[1m]', 32_000)).toBe(1_000_000);
    expect(contextWindowForModel(undefined, 32_000)).toBe(DEFAULT_CONTEXT_WINDOW);
  });
});
