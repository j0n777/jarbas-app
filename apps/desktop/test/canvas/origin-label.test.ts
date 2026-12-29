import { describe, expect, it } from 'vitest';
import { ORIGIN_TITLE_MAX, originLabel } from '../../src/renderer/canvas/status';

const origin = (provider: 'claude' | 'codex' | 'opencode' | 'claude-chat', title: string) => ({ externalOrigin: { provider, externalId: 'x', title } });

describe('originLabel (a session continued from another tool)', () => {
  it('none for a session of the app itself', () => {
    expect(originLabel({})).toBeUndefined();
  });

  it('"do <ferramenta>: <título>" with the provider\'s label', () => {
    expect(originLabel(origin('claude', 'Corrigir o login'))).toBe('do Claude Code: Corrigir o login');
    expect(originLabel(origin('codex', 'x'))).toBe('do Codex: x');
    expect(originLabel(origin('claude-chat', 'conversa'))).toBe('do claude.ai (chat): conversa');
  });

  it('the title is untrusted: controls, bidi marks and line breaks go, and it is cut to 60 characters with an ellipsis', () => {
    expect(originLabel(origin('claude', 'a‮b\nc\u001b[31md'))).toBe('do Claude Code: ab cd');
    const long = originLabel(origin('claude', 'y'.repeat(300)))!;
    expect(long).toBe(`do Claude Code: ${'y'.repeat(ORIGIN_TITLE_MAX - 1)}…`);
    expect(ORIGIN_TITLE_MAX).toBe(60);
  });

  it('an empty (or all-invisible) title leaves just the tool', () => {
    expect(originLabel(origin('claude', ''))).toBe('do Claude Code');
    expect(originLabel(origin('claude', '​‮ '))).toBe('do Claude Code');
  });
});
