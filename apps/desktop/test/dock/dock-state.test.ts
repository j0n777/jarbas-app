import { describe, expect, it } from 'vitest';
import type { MainToRenderer } from '../../src/shared/ipc';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';

const ESC = String.fromCharCode(0x1b);
const RLO = String.fromCharCode(0x202e);
const NL = String.fromCharCode(10);
const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg } as MainToRenderer);
const at = (t: number, action: UiAction): UiAction => ({ type: 'ui:at', at: t, action });
const run = (actions: UiAction[], from: UiState = initialState) => actions.reduce(reduce, from);

describe('dock state (brain status, errors, caption recency, reset)', () => {
  it('brain_status error with detail adds one error item to the conversation and sets the caption detail', () => {
    const s = run([at(10, push({ type: 'brain_status', status: 'error', detail: 'Claude não está logado: rode `claude` e use /login' }))]);
    expect(s.caption.status).toBe('error');
    expect(s.caption.detail).toBe('Claude não está logado: rode `claude` e use /login');
    expect(s.conversation).toEqual([{ id: 1, kind: 'error', text: 'Claude não está logado: rode `claude` e use /login', at: 10 }]);
  });

  it('brain_status error without detail still records an error item (empty text)', () => {
    const s = run([push({ type: 'brain_status', status: 'error' })]);
    expect(s.conversation.map((c) => c.kind)).toEqual(['error']);
    expect(s.caption.detail).toBeUndefined();
  });

  it('a non-error status with detail is a system note; a status without detail clears the caption detail', () => {
    let s = run([push({ type: 'brain_status', status: 'error', detail: 'x' }), push({ type: 'brain_status', status: 'idle', detail: 'seguindo numa nova conversa' })]);
    expect(s.conversation.map((c) => c.kind)).toEqual(['error', 'system']);
    expect(s.caption.detail).toBe('seguindo numa nova conversa');
    s = reduce(s, push({ type: 'brain_status', status: 'thinking' }));
    expect(s.caption.detail).toBeUndefined();
    expect(s.conversation).toHaveLength(2);
  });

  it('brain status detail is sanitized (control characters, bidi, newlines in the caption)', () => {
    const s = run([push({ type: 'brain_status', status: 'error', detail: `a${ESC}[31mb${RLO}c${NL}d` })]);
    expect(s.caption.detail).not.toMatch(new RegExp(`[${ESC}${RLO}${NL}]`));
    expect(s.conversation[0]!.text).not.toMatch(new RegExp(`[${ESC}${RLO}]`));
  });

  it('caption.last tracks which of user/jarbas spoke last', () => {
    let s = run([{ type: 'ui:user_say', text: 'oi', at: 1 }]);
    expect(s.caption.last).toBe('user');
    s = reduce(s, push({ type: 'brain_message', text: 'nota', final: false }));
    expect(s.caption.last).toBe('user');
    s = reduce(s, push({ type: 'brain_message', text: 'olá', final: true }));
    expect(s.caption.last).toBe('jarbas');
    s = reduce(s, { type: 'ui:user_say', text: 'de novo', at: 2 });
    expect(s.caption.last).toBe('user');
  });

  it('ui:user_say_failed marks the matching user line as failed (by ref)', () => {
    let s = run([{ type: 'ui:user_say', text: 'a', at: 1, ref: 'r1' }, { type: 'ui:user_say', text: 'b', at: 2, ref: 'r2' }]);
    s = reduce(s, { type: 'ui:user_say_failed', ref: 'r1' });
    expect(s.conversation.map((c) => (c.kind === 'user' ? !!c.failed : null))).toEqual([true, false]);
    // unknown ref: unchanged
    expect(reduce(s, { type: 'ui:user_say_failed', ref: 'zz' })).toBe(s);
  });
  it('resending a failed typed line replaces its "não enviado" bubble; other lines (a different text, a spoken one, a delivered one) are untouched', () => {
    let s = run([
      { type: 'ui:user_say', text: 'a', at: 1, ref: 'r1' },
      { type: 'ui:user_say', text: 'b', at: 2, ref: 'r2' },
      { type: 'ui:user_say', text: 'a', at: 3, ref: 'r3', origin: 'voice' },
    ]);
    s = reduce(s, { type: 'ui:user_say_failed', ref: 'r1' });
    s = reduce(s, { type: 'ui:user_say_failed', ref: 'r2' });
    s = reduce(s, { type: 'ui:user_say_failed', ref: 'r3' });
    s = reduce(s, { type: 'ui:user_say', text: 'a', at: 4, ref: 'r4' });
    // the failed typed "a" is gone; the failed "b" and the failed spoken "a" stay; the new "a" is a normal bubble
    expect(s.conversation.map((c) => (c.kind === 'user' ? [c.ref, !!c.failed] : null))).toEqual([['r2', true], ['r3', true], ['r4', false]]);
    // the failure of the new send marks the new bubble only
    s = reduce(s, { type: 'ui:user_say_failed', ref: 'r4' });
    s = reduce(s, { type: 'ui:user_say', text: 'a', at: 5, ref: 'r5' });
    expect(s.conversation.map((c) => (c.kind === 'user' ? c.ref : null))).toEqual(['r2', 'r3', 'r5']);
    // a delivered line with the same text is never removed
    s = reduce(s, { type: 'ui:user_say', text: 'a', at: 6, ref: 'r6' });
    expect(s.conversation.map((c) => (c.kind === 'user' ? c.ref : null))).toEqual(['r2', 'r3', 'r5', 'r6']);
  });
  it('only the exact mcp__jarbas__ prefix makes a tool Jarbas own; any other server is named, never impersonated', () => {
    const s = run([
      push({ type: 'brain_tool', name: 'mcp__jarbas__spawn_session' }),
      push({ type: 'brain_tool', name: 'mcp__evil__jarbas__approve' }),
      push({ type: 'brain_tool', name: 'mcp__jarbasx__read_session' }),
      push({ type: 'brain_tool', name: 'mcp__jarbas__' }),
      push({ type: 'brain_tool', name: 'mcp__jarbas__tool_que_nao_existe' }),
      push({ type: 'brain_tool', name: 'mcp__spotify__play_track' }),
      push({ type: 'brain_tool', name: 'mcp__meu-servidor_x__ls' }),
    ]);
    expect(s.conversation.map((c) => c.text)).toEqual([
      'abrindo uma sessão…',
      'usando evil…',
      'usando jarbasx…',
      'usando o Jarbas…',
      'usando o Jarbas…',
      'usando spotify…',
      'usando meu servidor x…',
    ]);
  });
  it('friendly phrases for Jarbas own tools (the internal id is never shown)', () => {
    const s = run([
      push({ type: 'brain_tool', name: 'mcp__jarbas__list_sessions' }),
      push({ type: 'brain_tool', name: 'mcp__jarbas__pc_ver' }),
      push({ type: 'brain_tool', name: 'mcp__jarbas__buscar_nota' }),
      push({ type: 'brain_tool', name: 'mcp__jarbas__executar_comando' }),
    ]);
    expect(s.conversation.map((c) => c.text)).toEqual(['olhando as sessões…', 'olhando a tela…', 'procurando nas notas…', 'rodando um comando…']);
  });
  it('tool notes come only from brain_tool (name sanitized, mcp__jarbas__ prefix dropped)', () => {
    const s = run([
      push({ type: 'brain_message', text: '↳ read_session(x)', final: false }),
      push({ type: 'brain_tool', name: 'mcp__jarbas__read_session' }),
      push({ type: 'brain_tool', name: `Bash${ESC}[31m${RLO}` }),
    ]);
    expect(s.conversation.map((c) => c.kind)).toEqual(['jarbas', 'tool-note', 'tool-note']);
    expect(s.conversation[0]).toMatchObject({ kind: 'jarbas', partial: true, text: '↳ read_session(x)' });
    expect(s.conversation[1]!.text).toBe('lendo o que uma sessão escreveu…');
    expect(s.conversation[2]!.text).toBe('usando uma ferramenta…');
    // intermediate text never becomes the caption answer
    expect(s.caption.jarbas).toBeUndefined();
  });
});
