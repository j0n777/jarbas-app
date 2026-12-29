import { describe, expect, it } from 'vitest';
import {
  ClientMessage,
  DEFAULT_VAULT_SETTINGS,
  PROTOCOL_VERSION,
  REFLECTION_EXCERPT_MAX,
  Reflexao,
  ReflectionRecord,
  ServerMessage,
  SkillProposal,
  VAULT_MAP_MAX,
  VaultSettings,
  VaultSettingsPatch,
  VaultStatus,
} from '../src/index';

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) => s.safeParse(v).success;
const refl = {
  titulo: 'Escrevi o plano',
  resumo: 'Fechei o plano da frente 3.',
  funcionou: ['testes primeiro'],
  repetiu: [],
  aprendizados: ['o índice é derivado'],
  memorias: [{ categoria: 'preferencia', texto: 'Prefere respostas curtas', motivo: 'pediu' }],
  plano: { titulo: 'Próximos passos', passos: ['abrir PR'] },
  skill: { nome: 'resumo-de-plano', descricao: 'Resume planos', corpo: 'Passos: 1. ler', motivo: 'repetiu 3 vezes' },
};

describe('protocol vault (Front 3, additive to v8)', () => {
  it('is at version 9 since Front 4 (Front 3 messages are additive to v8)', () => {
    expect(PROTOCOL_VERSION).toBe(9);
    expect(VAULT_MAP_MAX).toBe(6000);
    expect(REFLECTION_EXCERPT_MAX).toBe(16 * 1024);
  });

  it('VaultSettings: default parses; reads the whole vault by default; auto memory on', () => {
    expect(ok(VaultSettings, DEFAULT_VAULT_SETTINGS)).toBe(true);
    expect(DEFAULT_VAULT_SETTINGS).toMatchObject({ folder: null, scope: 'vault', memoriaAuto: 'automatica' });
    // a value stored by an older version reads as the new one; the old acknowledgement field is gone from the patch
    expect(VaultSettings.parse({ ...DEFAULT_VAULT_SETTINGS, memoriaAuto: 'baixo_risco' }).memoriaAuto).toBe('automatica');
    expect(ok(VaultSettings, { ...DEFAULT_VAULT_SETTINGS, memoriaAuto: 'off' })).toBe(true);
    expect(ok(ClientMessage, { type: 'set_vault_settings', reqId: 'r', settings: { memoriaAuto: 'automatica', acknowledgeAuto: true } })).toBe(false);
    expect(ok(VaultSettings, { ...DEFAULT_VAULT_SETTINGS, extra: 1 })).toBe(false);
    expect(ok(VaultSettings, { ...DEFAULT_VAULT_SETTINGS, memoriaAuto: 'tudo' })).toBe(false);
    expect(ok(VaultSettings, { ...DEFAULT_VAULT_SETTINGS, exclude: ['a/b'] })).toBe(false);
    expect(ok(VaultSettings, { ...DEFAULT_VAULT_SETTINGS, exclude: ['a\\b'] })).toBe(false);
    expect(ok(VaultSettings, { ...DEFAULT_VAULT_SETTINGS, exclude: Array.from({ length: 21 }, (_, i) => `p${i}`) })).toBe(false);
    expect(ok(VaultSettings, { ...DEFAULT_VAULT_SETTINGS, exclude: Array.from({ length: 20 }, (_, i) => `p${i}`) })).toBe(true);
    expect(ok(VaultSettings, { ...DEFAULT_VAULT_SETTINGS, exclude: ['x'.repeat(81)] })).toBe(false);
    for (const [k, v] of [['minMinutos', 0], ['minMinutos', 121], ['maxPorDia', 0], ['maxPorDia', 21]] as const) {
      expect(ok(VaultSettings, { ...DEFAULT_VAULT_SETTINGS, reflexao: { ...DEFAULT_VAULT_SETTINGS.reflexao, [k]: v } }), `${k}=${v}`).toBe(false);
    }
  });

  it('VaultSettingsPatch: partial, strict', () => {
    expect(ok(VaultSettingsPatch, {})).toBe(true);
    expect(ok(VaultSettingsPatch, { reflexao: { ligada: false } })).toBe(true);
    expect(ok(VaultSettingsPatch, { reflexao: { ligada: false, x: 1 } })).toBe(false);
    expect(ok(VaultSettingsPatch, { folder: null })).toBe(true);
    expect(ok(VaultSettingsPatch, { nope: 1 })).toBe(false);
  });

  it('Reflexao: the valid example passes; limits are exact; extra fields discard it whole', () => {
    expect(ok(Reflexao, refl)).toBe(true);
    expect(ok(Reflexao, { ...refl, extra: 1 })).toBe(false);
    expect(ok(Reflexao, { ...refl, titulo: 'x'.repeat(100) })).toBe(true);
    expect(ok(Reflexao, { ...refl, titulo: 'x'.repeat(101) })).toBe(false);
    expect(ok(Reflexao, { ...refl, titulo: '' })).toBe(false);
    expect(ok(Reflexao, { ...refl, resumo: 'x'.repeat(601) })).toBe(false);
    expect(ok(Reflexao, { ...refl, funcionou: Array(6).fill('a') })).toBe(false);
    expect(ok(Reflexao, { ...refl, funcionou: ['x'.repeat(201)] })).toBe(false);
    const m = refl.memorias[0]!;
    expect(ok(Reflexao, { ...refl, memorias: [m, m, m] })).toBe(true);
    expect(ok(Reflexao, { ...refl, memorias: [m, m, m, m] })).toBe(false);
    expect(ok(Reflexao, { ...refl, memorias: [{ ...m, categoria: 'segredo' }] })).toBe(false);
    expect(ok(Reflexao, { ...refl, memorias: [{ ...m, extra: 1 }] })).toBe(false);
    expect(ok(Reflexao, { ...refl, plano: null, skill: null })).toBe(true);
    expect(ok(Reflexao, { ...refl, plano: { titulo: 't', passos: [] } })).toBe(false);
    expect(ok(Reflexao, { ...refl, plano: { titulo: 't', passos: Array(9).fill('p') } })).toBe(false);
    expect(ok(Reflexao, { ...refl, plano: { titulo: 't', passos: Array(8).fill('p') } })).toBe(true);
    expect(ok(Reflexao, { ...refl, skill: { ...refl.skill, corpo: 'x'.repeat(4001) } })).toBe(false);
    expect(ok(Reflexao, { ...refl, skill: { ...refl.skill, corpo: 'x'.repeat(4000) } })).toBe(true);
  });

  it('skill names: lowercase slug only (no .., uppercase, space, slash, one char, 41 chars)', () => {
    for (const nome of ['..', '../x', 'Resumo', 'a b', 'a/b', 'a', '-ab', 'a'.repeat(41), 'a_b', 'résumé']) {
      expect(ok(Reflexao, { ...refl, skill: { ...refl.skill, nome } }), nome).toBe(false);
      expect(ok(SkillProposal, { id: 1, status: 'pendente', name: nome, description: 'd', body: 'b', reason: 'r', reflectionId: null, createdAt: 1, expiresAt: 2 }), nome).toBe(false);
    }
    for (const nome of ['ab', 'a1', 'resumo-de-plano', 'a'.repeat(40)]) expect(ok(Reflexao, { ...refl, skill: { ...refl.skill, nome } }), nome).toBe(true);
  });

  it('ReflectionRecord and VaultStatus are strict', () => {
    const rec = { id: 1, kind: 'manual', status: 'ok', code: null, title: 't', summary: 's', notePath: 'Jarbas/reflexoes/x.md', madeMemories: 1, madePlan: true, madeSkill: false, inChars: 10, outChars: 5, createdAt: 1, finishedAt: 2 };
    expect(ok(ReflectionRecord, rec)).toBe(true);
    expect(ok(ReflectionRecord, { ...rec, status: 'quebrada' })).toBe(false);
    expect(ok(ReflectionRecord, { ...rec, extra: 1 })).toBe(false);
    for (const status of ['pendente', 'ok', 'ignorada', 'invalida', 'falhou', 'adiada_por_limite', 'indisponivel']) expect(ok(ReflectionRecord, { ...rec, status })).toBe(true);
    const st = { state: 'ok', notes: 3, truncated: false, scanning: false, mapAt: null, mapChars: 0, mapUserOwned: false };
    expect(ok(VaultStatus, st)).toBe(true);
    expect(ok(VaultStatus, { ...st, folder: 'C:\\x' })).toBe(false);
  });

  it('the control messages parse, carry nothing extra, and the pushes parse', () => {
    const msgs = [
      { type: 'get_vault_settings' },
      { type: 'set_vault_settings', settings: { scope: 'jarbas' } },
      { type: 'vault_status' },
      { type: 'vault_refresh_map' },
      { type: 'list_reflections', limit: 10 },
      { type: 'reflect_now', source: { kind: 'session', id: 'abc' } },
      { type: 'create_task_from_reflection', id: 1 },
      { type: 'list_skill_proposals' },
      { type: 'dismiss_skill_proposal', id: 1 },
      { type: 'undo_memory_auto', proposalId: 1 },
      { type: 'list_memory_discards' },
      { type: 'restore_memory_discard', id: 1 },
      { type: 'undo_skill_auto', name: 'publicar-landing' },
    ];
    for (const m of msgs) {
      expect(ok(ClientMessage, { ...m, reqId: 'r' }), m.type).toBe(true);
      expect(ok(ClientMessage, { ...m, reqId: 'r', extra: 1 }), `${m.type}+extra`).toBe(false);
    }
    expect(ok(ClientMessage, { type: 'reflect_now', reqId: 'r', source: { kind: 'task', id: 0 } })).toBe(false);
    expect(ok(ClientMessage, { type: 'list_reflections', reqId: 'r', limit: 101 })).toBe(false);
    expect(ok(ServerMessage, { type: 'memory_auto_saved', proposalId: 1, memoryIds: [2], texts: ['x'] })).toBe(true);
    expect(ok(ServerMessage, { type: 'memory_discarded', id: 1, code: 'nao_apoiada', count: 1 })).toBe(true);
    expect(ok(ServerMessage, { type: 'memory_discarded', id: 1, code: 'inventado', count: 1 })).toBe(false);
    expect(ok(ServerMessage, { type: 'skill_auto_created', name: 'publicar-landing', kind: 'nova' })).toBe(true);
    expect(ok(ServerMessage, { type: 'vault_update', status: { state: 'sem_vault', notes: 0, truncated: false, scanning: false, mapAt: null, mapChars: 0, mapUserOwned: false } })).toBe(true);
  });
});
