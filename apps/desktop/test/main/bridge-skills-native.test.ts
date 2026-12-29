import type { SkillPreview } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { Bridge, type ClientLike, SKILL_CANCELLED, SKILL_PREVIEW_UNKNOWN, type SkillConfirmation } from '../../src/main/bridge';
import type { MainToRenderer } from '../../src/shared/ipc';

const TOKEN_C = 'c'.repeat(43);
const TOKEN_R = 'r'.repeat(43);
const flush = () => new Promise((r) => setTimeout(r, 0));

const pv = (patch: Partial<SkillPreview> = {}): SkillPreview => ({
  previewId: 'pv1',
  contentSha256: 'b'.repeat(64),
  origem: 'github',
  kind: 'nova',
  nome: 'eco',
  skillMdFinal: '---\nname: eco\n---\ncorpo\n',
  arquivos: [
    { caminho: 'SKILL.md', bytes: 20 },
    { caminho: 'ref.md', bytes: 10 },
  ],
  bytes: 30,
  removidoNaNormalizacao: [],
  diff: null,
  aviso: [],
  fonte: { tipo: 'github', rotulo: `acme/skills@${'e'.repeat(12)}` },
  expiraEm: 1,
  ...patch,
});

async function setup(confirm?: (ask: SkillConfirmation) => Promise<boolean>) {
  const emitted: MainToRenderer[] = [];
  const requests: { type: string }[] = [];
  const asked: SkillConfirmation[] = [];
  let answer: unknown = null;
  let clock = 1_000_000;
  const client: ClientLike = {
    connect: async () => {},
    request: async (req) => {
      requests.push(req as { type: string });
      return answer;
    },
    close: () => {},
  };
  const bridge = new Bridge({
    emit: (m) => void emitted.push(m),
    createClient: () => client,
    layout: { load: async () => ({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async () => {} },
    pickFolder: async () => 'C:Notas',
    log: () => {},
    now: () => clock,
    ...(confirm ? { confirmSkill: async (a: SkillConfirmation) => (asked.push(a), confirm(a)) } : {}),
  });
  await bridge.attach({ port: 1, controlToken: TOKEN_C, readToken: TOKEN_R, external: false });
  const send = async (id: string, req: unknown, result?: unknown) => {
    if (result !== undefined) answer = result;
    bridge.handleRenderer({ type: 'request', id, req });
    await flush();
    return emitted.filter((m) => m.type === 'response' && m.id === id).at(-1) as { ok: boolean; error?: string } | undefined;
  };
  return { send, requests, asked, tick: (ms: number) => void (clock += ms) };
}
const approve = { type: 'skill_approve', previewId: 'pv1', contentSha256: 'b'.repeat(64) };
const fromSource = { type: 'preview_skill_from_source', sourceId: 1, path: 'skills/eco/SKILL.md', commitSha: 'e'.repeat(40) };

describe('Bridge: native confirmation of skills that come from outside (Front 4, D5)', () => {
  it('a GitHub preview: the native box repeats origin, files, bytes and the short hash (from the daemon preview), then the approval goes through', async () => {
    const t = await setup(async () => true);
    await t.send('p', fromSource, pv());
    expect((await t.send('a', approve, null))?.ok).toBe(true);
    expect(t.asked).toEqual([{ kind: 'install', verb: 'instalar', origin: `acme/skills@${'e'.repeat(12)}`, files: 2, bytes: 30, sha12: 'b'.repeat(12) }]);
    expect(t.requests.map((r) => r.type)).toEqual(['preview_skill_from_source', 'skill_approve']);
  });

  it('an update says "atualizar"; Hermes and an altered copy ask too; a model-written proposal asks its own box; a restored version asks nothing native', async () => {
    const t = await setup(async () => true);
    await t.send('p1', { type: 'check_skill_update', name: 'eco' }, pv({ kind: 'melhoria' }));
    await t.send('a1', approve, null);
    expect(t.asked.at(-1)).toMatchObject({ verb: 'atualizar' });
    await t.send('p2', fromSource, pv({ origem: 'hermes', fonte: { tipo: 'hermes', rotulo: 'Hermes' } }));
    await t.send('a2', approve, null);
    expect(t.asked.at(-1)).toMatchObject({ origin: 'Hermes' });
    await t.send('p3', { type: 'restore_skill_version', name: 'eco', sha12: 'a'.repeat(12) }, pv({ origem: 'propria', fonte: null, aviso: ['esta é a cópia alterada fora do Jarbas'] }));
    await t.send('a3', approve, null);
    expect(t.asked).toHaveLength(3);
    expect(t.asked.at(-1)).toMatchObject({ origin: 'cópia alterada fora do Jarbas' });
    await t.send('p4', { type: 'preview_skill_proposal', id: 1 }, pv({ origem: 'proposta', fonte: null }));
    expect((await t.send('a4', approve, null))?.ok).toBe(true);
    expect(t.asked).toHaveLength(4);
    expect(t.asked.at(-1)).toEqual({ kind: 'proposal', verb: 'instalar', files: 2, bytes: 30, sha12: 'b'.repeat(12) });
    await t.send('p5', { type: 'restore_skill_version', name: 'eco', sha12: 'a'.repeat(12) }, pv({ origem: 'restaurada', fonte: null }));
    expect((await t.send('a5', approve, null))?.ok).toBe(true);
    expect(t.asked).toHaveLength(4);
  });

  it('approving a model-written proposal needs the native yes too: a denial sends nothing to the daemon (review finding 10)', async () => {
    const t = await setup(async () => false);
    await t.send('p', { type: 'preview_skill_proposal', id: 1 }, pv({ origem: 'proposta', fonte: null }));
    expect(await t.send('a', approve)).toMatchObject({ ok: false, error: SKILL_CANCELLED });
    expect(t.requests.map((r) => r.type)).toEqual(['preview_skill_proposal']);
  });

  it('turning "pode ser usada sozinha" ON asks the native box; turning it off or changing only the availability asks nothing (review finding 10)', async () => {
    const t = await setup(async () => true);
    expect((await t.send('f1', { type: 'set_skill_flags', name: 'eco', automatica: true }, null))?.ok).toBe(true);
    expect(t.asked).toEqual([{ kind: 'automatic', name: 'eco' }]);
    expect((await t.send('f2', { type: 'set_skill_flags', name: 'eco', automatica: false }, null))?.ok).toBe(true);
    expect((await t.send('f3', { type: 'set_skill_flags', name: 'eco', disponivelParaSessoes: false }, null))?.ok).toBe(true);
    expect(t.asked).toHaveLength(1);
    const no = await setup(async () => false);
    expect(await no.send('f4', { type: 'set_skill_flags', name: 'eco', automatica: true })).toMatchObject({ ok: false, error: SKILL_CANCELLED });
    expect(no.requests).toEqual([]);
    const none = await setup();
    expect(await none.send('f5', { type: 'set_skill_flags', name: 'eco', automatica: true })).toMatchObject({ ok: false, error: SKILL_CANCELLED });
  });

  it('a denied native box sends nothing to the daemon and the refusal is fixed; an ask right after is held by the cooldown', async () => {
    const t = await setup(async () => false);
    await t.send('p', fromSource, pv());
    expect(await t.send('a', approve)).toMatchObject({ ok: false, error: SKILL_CANCELLED });
    expect(await t.send('b', approve)).toMatchObject({ ok: false, error: SKILL_CANCELLED });
    expect(t.asked).toHaveLength(1);
    expect(t.requests.map((r) => r.type)).toEqual(['preview_skill_from_source']);
  });

  it('an approval of a preview main never saw, or with another hash, is refused before anything is asked or sent; no native handler = refused', async () => {
    const t = await setup(async () => true);
    expect(await t.send('a', approve)).toMatchObject({ ok: false, error: SKILL_PREVIEW_UNKNOWN });
    await t.send('p', fromSource, pv());
    expect(await t.send('b', { ...approve, contentSha256: 'c'.repeat(64) })).toMatchObject({ ok: false, error: SKILL_PREVIEW_UNKNOWN });
    expect(t.asked).toEqual([]);
    expect(t.requests.map((r) => r.type)).toEqual(['preview_skill_from_source']);
    const none = await setup();
    await none.send('p', fromSource, pv());
    expect(await none.send('a', approve)).toMatchObject({ ok: false, error: SKILL_CANCELLED });
  });

  it('a preview is used once: approving it again is "desconhecida"', async () => {
    const t = await setup(async () => true);
    await t.send('p', { type: 'preview_skill_proposal', id: 1 }, pv({ origem: 'proposta', fonte: null }));
    expect((await t.send('a', approve, null))?.ok).toBe(true);
    expect(await t.send('b', approve)).toMatchObject({ ok: false, error: SKILL_PREVIEW_UNKNOWN });
  });

  it('adding a source asks the native box with the exact owner/repo and ref; a denial sends nothing', async () => {
    const t = await setup(async (a) => a.kind === 'source' && a.text.includes('acme/skills'));
    const source = { kind: 'github', owner: 'acme', repo: 'skills', ref: 'main' };
    expect((await t.send('s1', { type: 'add_skill_source', source }, { id: 1 }))?.ok).toBe(true);
    expect(t.asked[0]).toMatchObject({ kind: 'source', text: expect.stringContaining('Adicionar acme/skills na ref main?') });
    expect(await t.send('s2', { type: 'add_skill_source', source: { kind: 'hermes' } })).toMatchObject({ ok: false, error: SKILL_CANCELLED });
    expect(t.asked[1]).toMatchObject({ text: expect.stringContaining('Hermes') });
    expect(t.requests.map((r) => r.type)).toEqual(['add_skill_source']);
  });
});
