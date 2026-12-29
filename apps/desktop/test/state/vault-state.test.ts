import type { ReflectionRecord, ServerMessage, SkillProposal, VaultSettings, VaultStatus } from '@jarbas/protocol';
import { DEFAULT_VAULT_SETTINGS } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { initialState, reduce, reduceWithEffects } from '../../src/renderer/state/reducers';
import { Store } from '../../src/renderer/state/store';
import { AUTO_UNDO_VISIBLE_MS, MAX_AUTO_SAVED, type UiState } from '../../src/renderer/state/types';
import type { MainToRenderer } from '../../src/shared/ipc';

const push = (msg: ServerMessage): MainToRenderer => ({ type: 'push', msg }) as MainToRenderer;
const open: UiState = { ...initialState, conn: 'open' };
const rec = (id: number, over: Partial<ReflectionRecord> = {}): ReflectionRecord => ({
  id,
  kind: 'tarefa_concluida',
  status: 'ok',
  code: null,
  title: `Reflexão ${id}`,
  summary: 'resumo',
  notePath: 'Jarbas/reflexoes/a.md',
  madeMemories: 0,
  madePlan: false,
  madeSkill: false,
  inChars: 1000,
  outChars: 500,
  createdAt: id,
  finishedAt: id + 1,
  ...over,
});
const status: VaultStatus = { state: 'ok', notes: 3, truncated: false, scanning: false, mapAt: 5, mapChars: 400, mapUserOwned: false };

describe('Front 3 in the renderer state', () => {
  it('a (re)connection re-lists the vault settings, status, reflections and skill drafts', () => {
    const { effects } = reduceWithEffects({ ...initialState, conn: 'connecting' }, { type: 'conn', state: 'open' });
    const types = effects.map((e) => e.type);
    for (const t of ['get_vault_settings', 'vault_status', 'list_reflections', 'list_skill_proposals']) expect(types).toContain(t);
  });

  it('vault_update pushes the status; the settings come only from the daemon answer', () => {
    let s = reduce(open, push({ type: 'vault_update', status }));
    expect(s.vaultStatus).toEqual(status);
    expect(s.vaultSettings).toBeUndefined();
    const settings: VaultSettings = { ...DEFAULT_VAULT_SETTINGS, memoriaAuto: 'off' };
    s = reduce(s, { type: 'ui:vault_settings_loaded', settings });
    expect(s.vaultSettings).toEqual(settings);
  });

  it('reflection_update upserts by id, newest first, and sanitizes what a model wrote', () => {
    let s = reduce(open, push({ type: 'reflection_update', record: rec(1) }));
    s = reduce(s, push({ type: 'reflection_update', record: rec(2, { title: 'Título‮ com\u0007 controle', summary: 'a​b' }) }));
    s = reduce(s, push({ type: 'reflection_update', record: rec(1, { status: 'falhou', code: 'chamada' }) }));
    expect(s.reflections.map((r) => [r.id, r.status])).toEqual([[2, 'ok'], [1, 'falhou']]);
    expect(s.reflections[0]!.title).not.toMatch(/[‮\u0007]/);
    expect(s.reflections[0]!.summary).not.toContain('​');
  });

  it('a list answer replaces the reflections (newest first); skill drafts are sanitized and shown as text', () => {
    let s = reduce(open, { type: 'ui:reflections_loaded', records: [rec(1), rec(3), rec(2)] });
    expect(s.reflections.map((r) => r.id)).toEqual([3, 2, 1]);
    const p: SkillProposal = { id: 1, status: 'pendente', name: 'publicar-landing', description: 'd', body: 'passo 1‮\u0007 passo 2', reason: 'r', reflectionId: 1, createdAt: 1, expiresAt: 2, kind: 'nova', baseSha: null };
    s = reduce(s, { type: 'ui:skill_proposals_loaded', proposals: [p] });
    expect(s.skillProposals[0]!.body).not.toMatch(/[‮\u0007]/);
  });

  it('skill_auto_created adds a toast for the skill the Jarbas made (its own key, the skill name kept for the undo); no request is sent', () => {
    const r = reduceWithEffects(open, { type: 'ui:at', at: 5000, action: push({ type: 'skill_auto_created', name: 'publicar-landing', kind: 'nova' }) });
    expect(r.state.autoSaved).toEqual([{ proposalId: -5000, texts: ['Criei a skill publicar-landing'], skill: 'publicar-landing', at: 5000 }]);
    expect(r.effects).toEqual([]);
    const m = reduceWithEffects(r.state, { type: 'ui:at', at: 6000, action: push({ type: 'skill_auto_created', name: 'publicar-landing', kind: 'melhoria' }) });
    expect(m.state.autoSaved.map((a) => a.texts[0])).toEqual(['Criei a skill publicar-landing', 'Atualizei a skill publicar-landing (uso automático desligado até você religar)']);
  });

  it('memory_auto_saved adds a toast (bounded, one per proposal); dismissing removes it', () => {
    let s = reduce(open, { type: 'ui:at', at: 1000, action: push({ type: 'memory_auto_saved', proposalId: 7, memoryIds: [1], texts: ['Prefere respostas curtas.‮'] }) });
    expect(s.autoSaved).toHaveLength(1);
    expect(s.autoSaved[0]).toMatchObject({ proposalId: 7, at: 1000 });
    expect(s.autoSaved[0]!.texts[0]).not.toContain('‮');
    s = reduce(s, { type: 'ui:at', at: 2000, action: push({ type: 'memory_auto_saved', proposalId: 7, memoryIds: [1], texts: ['x'] }) });
    expect(s.autoSaved).toHaveLength(1);
    for (let i = 10; i < 10 + MAX_AUTO_SAVED + 3; i++) s = reduce(s, push({ type: 'memory_auto_saved', proposalId: i, memoryIds: [], texts: ['t'] }));
    expect(s.autoSaved).toHaveLength(MAX_AUTO_SAVED);
    s = reduce(s, { type: 'ui:auto_saved_dismiss', proposalId: s.autoSaved[0]!.proposalId });
    expect(s.autoSaved).toHaveLength(MAX_AUTO_SAVED - 1);
    expect(AUTO_UNDO_VISIBLE_MS).toBe(30_000);
  });

  it('the store parses the four answers and rejects a malformed one without breaking', () => {
    const sent: unknown[] = [];
    const store = new Store((m) => sent.push(m));
    store.handle({ type: 'conn', state: 'open' });
    const ask = (t: string) => sent.find((x) => (x as { req?: { type: string } }).req?.type === t) as { id: string };
    store.handle({ type: 'response', id: ask('vault_status').id, ok: true, result: status });
    store.handle({ type: 'response', id: ask('get_vault_settings').id, ok: true, result: DEFAULT_VAULT_SETTINGS });
    store.handle({ type: 'response', id: ask('list_reflections').id, ok: true, result: [rec(1)] });
    store.handle({ type: 'response', id: ask('list_skill_proposals').id, ok: true, result: { not: 'a list' } });
    const s = store.getState();
    expect(s.vaultStatus).toEqual(status);
    expect(s.vaultSettings).toEqual(DEFAULT_VAULT_SETTINGS);
    expect(s.reflections).toHaveLength(1);
    expect(s.skillProposals).toEqual([]);
  });
});

describe('Lote G: monitor_notice in the renderer state', () => {
  it('adds one system line with the monitor name and the text (plain text, hidden characters dropped), no request sent', () => {
    const r = reduceWithEffects(open, { type: 'ui:at', at: 5000, action: push({ type: 'monitor_notice', name: 'preco-gpu', text: 'o preço caiu‮ de 3000 para 2700' }) });
    const last = r.state.conversation.at(-1)!;
    expect(last).toMatchObject({ kind: 'system' });
    const text = (last as { text: string }).text;
    expect(text).toContain('Monitor preco-gpu: o preço caiu');
    expect(text).not.toContain('‮');
    expect(r.effects).toEqual([]);
  });
});
