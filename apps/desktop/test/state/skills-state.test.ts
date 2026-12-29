import type { ServerMessage, SkillView } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { initialState, reduce, reduceWithEffects } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';
import type { MainToRenderer } from '../../src/shared/ipc';

const push = (msg: ServerMessage): MainToRenderer => ({ type: 'push', msg }) as MainToRenderer;
const open: UiState = { ...initialState, conn: 'open' };
const view = (nome: string, patch: Partial<SkillView> = {}): SkillView => ({ nome, descricao: `faz ${nome}`, origem: 'proposta', versao: 'a'.repeat(12), disponivelParaSessoes: true, automatica: false, estado: 'ok', instaladaEm: 1, fonte: null, ...patch });

describe('Front 4 in the renderer state', () => {
  it('a (re)connection lists the skills; a skill_update push re-lists the skills and the proposals (the daemon is the truth)', () => {
    const { effects } = reduceWithEffects({ ...initialState, conn: 'connecting' }, { type: 'conn', state: 'open' });
    expect(effects.map((e) => e.type)).toContain('list_skills');
    const r = reduceWithEffects(open, push({ type: 'skill_update', reason: 'installed' }));
    expect(r.effects.map((e) => e.type)).toEqual(['list_skills', 'list_skill_proposals']);
    expect(r.state).toBe(open);
  });

  it('the loaded skills are plain text: control and bidirectional characters in a description or a source label are stripped', () => {
    const s = reduce(open, {
      type: 'ui:skills_loaded',
      skills: [view('eco', { descricao: 'ola' + String.fromCharCode(0x202e) + String.fromCharCode(7) + 'mundo', fonte: { tipo: 'github', rotulo: 'a/b' + String.fromCharCode(0x200b) + '@abc' } })],
    });
    expect(s.skills).toHaveLength(1);
    expect(s.skills[0]!.descricao).not.toMatch(/[‮\u0007]/);
    expect(s.skills[0]!.fonte!.rotulo).not.toMatch(/​/);
  });
});
