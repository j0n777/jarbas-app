import { describe, expect, it } from 'vitest';
import { type BrainAction, BrainPolicy } from '../src/index';
import { DISPLAY_ROOT, fakeContext, session } from './fake-context';

const act = (over: Partial<Extract<BrainAction, { type: 'rodar_skill' }>> = {}): BrainAction => ({ type: 'rodar_skill', nome: 'eco', versao: 'abcdef012345', projeto: DISPLAY_ROOT, ...over });

function policy(level: 'perguntar' | 'automatico' | 'autonomo_total' | 'planejar', over: Parameters<typeof fakeContext>[0] = {}, ctxOver: Record<string, unknown> = {}) {
  const { ctx, state } = fakeContext(over);
  return { p: new BrainPolicy({ ...ctx, autonomy: () => level, sessionAutonomy: () => level, ...ctxOver }), state };
}

describe('BrainPolicy: rodar_skill', () => {
  it('listing and reading are allowed at every level (the tool wraps the text and taints the turn)', () => {
    for (const level of ['perguntar', 'automatico', 'autonomo_total', 'planejar'] as const) {
      const { p } = policy(level);
      expect(p.evaluate({ type: 'listar_skills' }).kind, level).toBe('allow');
      expect(p.evaluate({ type: 'ver_skill', nome: 'eco' }).kind, level).toBe('allow');
    }
  });

  it('the card text names the skill, its short version, the project and the exact request', () => {
    const { p } = policy('perguntar');
    expect(p.evaluate(act({ pedido: 'resuma o dia' }))).toEqual({ kind: 'confirm', summary: 'Rodar a skill eco (vabcdef012345) no projeto "Proj" com o pedido: resuma o dia' });
    expect(p.evaluate(act())).toEqual({ kind: 'confirm', summary: 'Rodar a skill eco (vabcdef012345) no projeto "Proj"' });
  });

  it('"automático" and above free a safe run with an audited grant; the verdict is n/a without a request', () => {
    expect(policy('automatico').p.evaluate(act())).toEqual({ kind: 'allow', grant: { level: 'automatico', rule: 'autonomy:automatico', verdict: 'n/a' } });
    expect(policy('autonomo_total').p.evaluate(act({ pedido: 'resuma' }))).toEqual({ kind: 'allow', grant: { level: 'autonomo_total', rule: 'autonomy:autonomo_total', verdict: 'safe' } });
  });

  it('a destructive or unreadable request confirms with the risk at every level', () => {
    for (const level of ['perguntar', 'automatico', 'autonomo_total'] as const) {
      const d = policy(level).p.evaluate(act({ pedido: 'rm -rf /' }));
      expect(d.kind, level).toBe('confirm');
      expect(d.kind === 'confirm' && d.risk?.kind, level).toBe('destructive');
    }
  });

  it('plan mode, an unregistered or relative project, an unknown task and too many brain sessions are refused with their codes', () => {
    expect(policy('planejar').p.evaluate(act())).toMatchObject({ kind: 'refuse', code: 'autonomy_plan' });
    const { p } = policy('autonomo_total');
    expect(p.evaluate(act({ projeto: 'C:\\outro' }))).toMatchObject({ kind: 'refuse', code: 'unregistered_project' });
    expect(p.evaluate(act({ projeto: 'rel/proj' }))).toMatchObject({ kind: 'refuse', code: 'invalid_path' });
    expect(policy('autonomo_total', {}, { taskOpen: () => false }).p.evaluate(act({ tarefa: 9 }))).toMatchObject({ kind: 'refuse', code: 'unknown_task' });
    const busy = policy('autonomo_total', { sessions: Array.from({ length: 5 }, (_, i) => session(`b${i}`)), brainCreated: new Set(['b0', 'b1', 'b2', 'b3', 'b4']) });
    expect(busy.p.evaluate(act())).toMatchObject({ kind: 'refuse', code: 'too_many_sessions' });
  });

  it('the request is judged like a Claude prompt: a leading ! / # @ or a quote is refused, so the daemon alone writes the slash', () => {
    const { p } = policy('autonomo_total');
    for (const pedido of ['/x', '!x', '#x', '@x', '-x', 'a "b"', 'a%b', 'a\nb', '', '   ']) expect(p.evaluate(act({ pedido })).kind, JSON.stringify(pedido)).toBe('refuse');
    expect(p.evaluate(act({ pedido: 'x'.repeat(481) }))).toMatchObject({ kind: 'refuse', code: 'text_too_long' });
  });

  it('installing nothing: the policy has no action for it (an unknown action is refused)', () => {
    const { p } = policy('autonomo_total');
    for (const type of ['instalar_skill', 'aprovar_skill', 'skill_approve']) expect(p.evaluate({ type } as unknown as BrainAction)).toMatchObject({ kind: 'refuse', code: 'unknown_action' });
  });
});
