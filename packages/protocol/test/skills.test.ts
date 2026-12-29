import { describe, expect, it } from 'vitest';
import {
  ClientMessage,
  COMPATIBLE_PROTOCOL_VERSIONS,
  PROTOCOL_VERSION,
  SKILL_ARGS_MAX,
  SKILL_FILES_MAX,
  SKILL_MD_MAX,
  SKILL_NAME_RE,
  SKILL_PACKAGE_MAX,
  ServerMessage,
  SkillDetail,
  SkillName,
  SkillPreview,
  SkillSource,
  SkillView,
} from '../src/index';

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) => s.safeParse(v).success;
const sha64 = 'a'.repeat(64);
const view = {
  nome: 'resumo-de-plano',
  descricao: 'Resume planos',
  origem: 'proposta',
  versao: 'abcdef012345',
  disponivelParaSessoes: true,
  automatica: false,
  estado: 'ok',
  instaladaEm: 1_700_000_000_000,
  fonte: null,
};
const preview = {
  previewId: 'p-1',
  contentSha256: sha64,
  origem: 'github',
  kind: 'nova',
  nome: 'eco',
  skillMdFinal: '---\nname: eco\n---\nfaça eco',
  arquivos: [{ caminho: 'SKILL.md', bytes: 30 }],
  bytes: 30,
  removidoNaNormalizacao: ['metadata'],
  diff: null,
  aviso: [],
  fonte: { tipo: 'github', rotulo: 'acme/skills@abcdef012345' },
  expiraEm: 1_700_000_600_000,
};
const req = (m: Record<string, unknown>) => ClientMessage.safeParse({ reqId: 'r1', ...m }).success;

describe('protocol v9 (Front 4, skills)', () => {
  it('is version 9 and still speaks to v5 to v8 clients', () => {
    expect(PROTOCOL_VERSION).toBe(9);
    expect(COMPATIBLE_PROTOCOL_VERSIONS).toEqual([5, 6, 7, 8, 9]);
    expect([SKILL_MD_MAX, SKILL_PACKAGE_MAX, SKILL_FILES_MAX]).toEqual([32 * 1024, 256 * 1024, 20]);
  });

  it('SkillName: lower-case ASCII, 2 to 40 characters, no dots, slashes, spaces, upper case or homoglyphs', () => {
    for (const n of ['eco', 'resumo-de-plano', 'a1', '0x', 'a'.repeat(40)]) expect(ok(SkillName, n), n).toBe(true);
    for (const n of ['', 'a', 'a'.repeat(41), 'Eco', 'e co', '../x', 'a/b', 'a\\b', '-eco', 'eco.md', 's\u043aill', 'eco\n', 'ec_o']) expect(ok(SkillName, n), JSON.stringify(n)).toBe(false);
    expect(SKILL_NAME_RE.test('con')).toBe(true); // reserved Windows names are refused by the format layer, not by the shape
  });

  it('SkillView and SkillDetail are strict', () => {
    expect(ok(SkillView, view)).toBe(true);
    expect(ok(SkillView, { ...view, estado: 'alterada_fora', fonte: { tipo: 'hermes', rotulo: 'Hermes' } })).toBe(true);
    expect(ok(SkillView, { ...view, extra: 1 })).toBe(false);
    expect(ok(SkillView, { ...view, estado: 'quebrada' })).toBe(false);
    expect(ok(SkillView, { ...view, versao: 'XYZ' })).toBe(false);
    expect(ok(SkillView, { ...view, origem: 'codex' })).toBe(false);
    expect(ok(SkillDetail, { view, skillMd: 'x', arquivos: [{ caminho: 'SKILL.md', bytes: 1 }], historico: [{ sha12: 'abcdef012345', em: 1 }] })).toBe(true);
    expect(ok(SkillDetail, { view, skillMd: 'x'.repeat(SKILL_MD_MAX + 1), arquivos: [], historico: [] })).toBe(false);
    expect(ok(SkillDetail, { view, skillMd: 'x', arquivos: [], historico: Array.from({ length: 6 }, () => ({ sha12: 'abcdef012345', em: 1 })) })).toBe(false);
  });

  it('SkillPreview: strict, hash is 64 hex, at most 20 files', () => {
    expect(ok(SkillPreview, preview)).toBe(true);
    expect(ok(SkillPreview, { ...preview, extra: true })).toBe(false);
    expect(ok(SkillPreview, { ...preview, contentSha256: 'g'.repeat(64) })).toBe(false);
    expect(ok(SkillPreview, { ...preview, contentSha256: 'a'.repeat(63) })).toBe(false);
    expect(ok(SkillPreview, { ...preview, kind: 'troca' })).toBe(false);
    expect(ok(SkillPreview, { ...preview, arquivos: Array.from({ length: 21 }, (_, i) => ({ caminho: `r${i}.md`, bytes: 1 })) })).toBe(false);
    expect(ok(SkillPreview, { ...preview, diff: '--- instalada\n+++ nova' })).toBe(true);
  });

  it('SkillSource: github needs a clean owner, repo and ref; hermes takes nothing else', () => {
    expect(ok(SkillSource, { kind: 'github', owner: 'acme', repo: 'skills.v2_x', ref: 'release/1.0' })).toBe(true);
    expect(ok(SkillSource, { kind: 'hermes' })).toBe(true);
    expect(ok(SkillSource, { kind: 'hermes', owner: 'x' })).toBe(false);
    expect(ok(SkillSource, { kind: 'github', owner: 'ac/me', repo: 'skills', ref: 'main' })).toBe(false);
    expect(ok(SkillSource, { kind: 'github', owner: '-acme', repo: 'skills', ref: 'main' })).toBe(false);
    expect(ok(SkillSource, { kind: 'github', owner: 'a'.repeat(40), repo: 'skills', ref: 'main' })).toBe(false);
    expect(ok(SkillSource, { kind: 'github', owner: 'acme', repo: 'a..b', ref: 'main' })).toBe(false);
    expect(ok(SkillSource, { kind: 'github', owner: 'acme', repo: 'skills', ref: '../main' })).toBe(false);
    expect(ok(SkillSource, { kind: 'github', owner: 'acme', repo: 'skills', ref: 'a b' })).toBe(false);
    expect(ok(SkillSource, { kind: 'github', owner: 'acme', repo: 'skills', ref: 'x'.repeat(101) })).toBe(false);
    expect(ok(SkillSource, { kind: 'github', owner: 'acme', repo: 'skills' })).toBe(false);
    expect(ok(SkillSource, { kind: 'gitlab', owner: 'acme', repo: 'skills', ref: 'main' })).toBe(false);
  });

  it('client messages: every one valid and strict', () => {
    expect(req({ type: 'list_skills' })).toBe(true);
    expect(req({ type: 'list_skills', extra: 1 })).toBe(false);
    expect(req({ type: 'get_skill', name: 'eco' })).toBe(true);
    expect(req({ type: 'get_skill', name: '../eco' })).toBe(false);
    expect(req({ type: 'set_skill_flags', name: 'eco', disponivelParaSessoes: false })).toBe(true);
    expect(req({ type: 'set_skill_flags', name: 'eco', automatica: 'sim' })).toBe(false);
    expect(req({ type: 'remove_skill', name: 'Eco' })).toBe(false);
    expect(req({ type: 'restore_skill_version', name: 'eco', sha12: 'abcdef012345' })).toBe(true);
    expect(req({ type: 'restore_skill_version', name: 'eco', sha12: 'abc' })).toBe(false);
    expect(req({ type: 'preview_skill_proposal', id: 1 })).toBe(true);
    expect(req({ type: 'preview_skill_proposal', id: 1, draft: { description: 'd', body: 'b' } })).toBe(true);
    expect(req({ type: 'preview_skill_proposal', id: 1, draft: { description: 'd', body: 'b', allowedTools: 'Bash' } })).toBe(false);
    expect(req({ type: 'preview_skill_proposal', id: 1, draft: { description: 'd', body: 'x'.repeat(4001) } })).toBe(false);
    expect(req({ type: 'preview_skill_proposal', id: 0 })).toBe(false);
    expect(req({ type: 'skill_preview', previewId: 'p1' })).toBe(true);
    expect(req({ type: 'skill_approve', previewId: 'p1', contentSha256: sha64 })).toBe(true);
    expect(req({ type: 'skill_approve', previewId: 'p1', contentSha256: 'a'.repeat(63) })).toBe(false);
    expect(req({ type: 'skill_approve', previewId: 'p1' })).toBe(false);
    expect(req({ type: 'list_skill_sources' })).toBe(true);
    expect(req({ type: 'add_skill_source', source: { kind: 'hermes' } })).toBe(true);
    expect(req({ type: 'add_skill_source', source: { kind: 'github', owner: 'a/b', repo: 'r', ref: 'main' } })).toBe(false);
    expect(req({ type: 'remove_skill_source', sourceId: 3 })).toBe(true);
    expect(req({ type: 'browse_skill_source', sourceId: 1, query: 'resumo' })).toBe(true);
    expect(req({ type: 'browse_skill_source', sourceId: 1, query: 'x'.repeat(101) })).toBe(false);
    expect(req({ type: 'preview_skill_from_source', sourceId: 1, path: 'skills/eco/SKILL.md', commitSha: 'a'.repeat(40) })).toBe(true);
    expect(req({ type: 'preview_skill_from_source', sourceId: 1, path: 'skills/eco/SKILL.md', commitSha: 'main' })).toBe(false);
    expect(req({ type: 'check_skill_update', name: 'eco' })).toBe(true);
    expect(req({ type: 'run_skill', name: 'eco', projectRoot: 'C:\\p' })).toBe(true);
    expect(req({ type: 'run_skill', name: 'eco', projectRoot: 'C:\\p', args: 'a'.repeat(SKILL_ARGS_MAX) })).toBe(true);
    expect(req({ type: 'run_skill', name: 'eco', projectRoot: 'C:\\p', args: 'a'.repeat(SKILL_ARGS_MAX + 1) })).toBe(false);
    expect(req({ type: 'run_skill', name: 'eco', projectRoot: 'C:\\p', shell: 'x' })).toBe(false);
  });

  it('skill_update push: a closed list of reasons', () => {
    for (const reason of ['installed', 'removed', 'proposals', 'flags', 'tampered']) expect(ok(ServerMessage, { type: 'skill_update', reason })).toBe(true);
    expect(ok(ServerMessage, { type: 'skill_update', reason: 'nome-da-skill' })).toBe(false);
    expect(ok(ServerMessage, { type: 'skill_update', reason: 'installed', name: 'eco' })).toBe(false);
  });
});
