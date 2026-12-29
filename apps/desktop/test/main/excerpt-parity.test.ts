import { describe, expect, it } from 'vitest';
// the core's source by relative path: the desktop has no dependency on @jarbas/core (that is the point of this test)
import { cleanLine, transcriptExcerpt } from '../../../../packages/core/src/external/text';
import { chatExcerpt, oneLine } from '../../src/main/external/chat-export';
import { EXCERPT_CASES, LINE_CASES } from '../fixtures/excerpt-parity';

describe('chatExcerpt (desktop) = transcriptExcerpt (core)', () => {
  for (const c of EXCERPT_CASES) {
    it(c.name, () => {
      const desktop = c.max === undefined ? chatExcerpt(c.messages) : chatExcerpt(c.messages, c.max);
      const core = c.max === undefined ? transcriptExcerpt(c.messages) : transcriptExcerpt(c.messages, c.max);
      expect(desktop).toBe(core);
      // (a limit below the 4-character marker is degenerate: both sides then return the marker and a sliver)
      if (c.max !== undefined && c.max >= 4) expect(desktop.length).toBeLessThanOrEqual(c.max);
    });
  }

  it('the fixtures exercise both the untouched and the cut branch', () => {
    const outs = EXCERPT_CASES.map((c) => transcriptExcerpt(c.messages, c.max));
    expect(outs.some((o) => o.startsWith('[…]\n'))).toBe(true);
    expect(outs.some((o) => o.startsWith('Usuário: '))).toBe(true);
    expect(outs.some((o) => o === '')).toBe(true);
  });
});

describe('oneLine (desktop) = cleanLine (core)', () => {
  for (const c of LINE_CASES) {
    it(c.name, () => {
      expect(oneLine(c.text, c.max)).toBe(cleanLine(c.text, c.max));
    });
  }
});
