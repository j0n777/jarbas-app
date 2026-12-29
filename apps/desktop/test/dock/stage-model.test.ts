import { describe, expect, it } from 'vitest';
import { stageVisible } from '../../src/renderer/dock/model';

describe('stageVisible (the centre stage)', () => {
  const quiet = { open: false, errorFresh: false };
  it('listening, thinking and speaking bring the big reactor to the centre; idle does not', () => {
    for (const s of ['listening', 'thinking', 'speaking'] as const) expect(stageVisible(s, quiet), s).toBe(true);
    expect(stageVisible('idle', quiet)).toBe(false);
  });
  it('an error holds the stage only while it is fresh', () => {
    expect(stageVisible('error', { open: false, errorFresh: true })).toBe(true);
    expect(stageVisible('error', quiet)).toBe(false);
  });
  it('an open conversation panel is always on the stage', () => {
    expect(stageVisible('idle', { open: true, errorFresh: false })).toBe(true);
  });
});
