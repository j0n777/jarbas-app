import { describe, expect, it } from 'vitest';
import { Bridge, type ClientLike } from '../../src/main/bridge';
import { SkillRoutineError } from '../../src/main/routines/runner';

const TOKEN_C = 'c'.repeat(43);
const TOKEN_R = 'r'.repeat(43);

async function setup(answer: () => unknown) {
  const requests: unknown[] = [];
  const client: ClientLike = {
    connect: async () => {},
    request: async (req) => {
      requests.push(req);
      return answer();
    },
    close: () => {},
  };
  const bridge = new Bridge({
    emit: () => {},
    createClient: () => client,
    layout: { load: async () => ({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async () => {} },
    pickFolder: async () => 'C:Notas',
    log: () => {},
  });
  await bridge.attach({ port: 1, controlToken: TOKEN_C, readToken: TOKEN_R, external: false });
  return { bridge, requests };
}

describe('Bridge: runSkill (the routine runner\'s "Rodar skill")', () => {
  it('sends run_skill through main\'s control client, labelled as a routine run, with only the fields given', async () => {
    const t = await setup(() => ({ id: 's1' }));
    await t.bridge.runSkill({ name: 'eco', projectRoot: 'C:\\p', args: 'resuma' });
    await t.bridge.runSkill({ name: 'eco', projectRoot: 'C:\\p' });
    expect(t.requests).toEqual([
      { type: 'run_skill', name: 'eco', projectRoot: 'C:\\p', args: 'resuma', via: 'rotina' },
      { type: 'run_skill', name: 'eco', projectRoot: 'C:\\p', via: 'rotina' },
    ]);
  });

  it('the daemon\'s fixed refusal codes become SkillRoutineError; any other failure stays itself', async () => {
    for (const code of ['skill_unknown', 'skill_unavailable'] as const) {
      const t = await setup(() => {
        throw new Error(`${code}: texto qualquer`);
      });
      const err = await t.bridge.runSkill({ name: 'eco', projectRoot: 'C:\\p' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SkillRoutineError);
      expect((err as SkillRoutineError).code).toBe(code);
    }
    const u = await setup(() => {
      throw new Error('projeto não registrado');
    });
    const other = await u.bridge.runSkill({ name: 'eco', projectRoot: 'C:\\p' }).catch((e: unknown) => e);
    expect(other).not.toBeInstanceOf(SkillRoutineError);
    expect((other as Error).message).toBe('projeto não registrado');
  });
});
