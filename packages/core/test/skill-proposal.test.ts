import { SKILL_PROPOSAL_EXPIRY_MS } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { SkillProposalError, SkillProposalRepo, Store } from '../src/index';

function repo() {
  let t = 1_000_000;
  const store = Store.open(':memory:');
  return { r: new SkillProposalRepo(store, { now: () => t }), advance: (ms: number) => void (t += ms) };
}
const ok = { name: 'publicar-landing', description: 'Publica a landing', body: 'Passo 1. Rodar os testes.\nPasso 2. Publicar.', reason: 'repetiu 3 vezes', reflectionId: 1 };
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof SkillProposalError) return e.code;
    throw e;
  }
  return 'no error';
};

describe('SkillProposalRepo (contract with the skills front)', () => {
  it('creates a pending proposal that expires in 30 days; pending() is what the other front reads', () => {
    const { r } = repo();
    const p = r.create(ok);
    expect(p).toMatchObject({ status: 'pendente', name: 'publicar-landing', reflectionId: 1 });
    expect(p.expiresAt - p.createdAt).toBe(SKILL_PROPOSAL_EXPIRY_MS);
    expect(r.pending().map((x) => x.id)).toEqual([p.id]);
  });

  it('rejects a bad name, empty or oversized text and invisible or control characters (the body is plain text)', () => {
    const { r } = repo();
    for (const name of ['Maiúscula', 'com espaço', '../x', 'a', '-x']) expect(code(() => r.create({ ...ok, name }))).toBe('invalid_name');
    expect(code(() => r.create({ ...ok, body: '' }))).toBe('invalid_text');
    expect(code(() => r.create({ ...ok, body: 'x'.repeat(4001) }))).toBe('invalid_text');
    expect(code(() => r.create({ ...ok, description: 'a​b' }))).toBe('invalid_text');
    expect(code(() => r.create({ ...ok, body: 'um\u0007dois' }))).toBe('invalid_text');
    expect(r.pending()).toEqual([]);
  });

  it('a second pending proposal with the same name is refused; after a dismissal the name is free again', () => {
    const { r } = repo();
    const p = r.create(ok);
    expect(code(() => r.create(ok))).toBe('duplicate_pending');
    r.dismiss(p.id);
    expect(() => r.create(ok)).not.toThrow();
  });

  it('dismiss only goes pendente -> recusada; nothing here approves or installs', () => {
    const { r } = repo();
    const p = r.create(ok);
    expect(r.dismiss(p.id).status).toBe('recusada');
    expect(code(() => r.dismiss(p.id))).toBe('not_pending');
    expect(code(() => r.dismiss(999))).toBe('unknown');
    expect(r.pending()).toEqual([]);
  });

  it('expires after 30 days', () => {
    const { r, advance } = repo();
    const p = r.create(ok);
    advance(SKILL_PROPOSAL_EXPIRY_MS + 1);
    expect(r.pending()).toEqual([]);
    expect(r.get(p.id)!.status).toBe('expirada');
    expect(code(() => r.dismiss(p.id))).toBe('not_pending');
  });
});
