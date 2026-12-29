import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillProposalRepo, SkillRepo, Store, normalizeSkill } from '@jarbas/core';
import { afterEach, describe, expect, it } from 'vitest';
import { BUNDLED_SKILLS, MONITOR_CHANGED_PREFIX, MONITOR_NO_CHANGE, MONITOR_STATE_DIR } from '../src/bundled-skills';
import { SkillService } from '../src/skill-service';
import { SkillStore } from '../src/skill-store';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-bundled-'));
  dirs.push(dataDir);
  const store = Store.open(':memory:');
  const skills = new SkillRepo(store);
  const disk = new SkillStore({ dataDir });
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const svc = new SkillService({ store, skills, proposals: new SkillProposalRepo(store), disk, audit: (actor, action, detail) => audits.push({ actor, action, detail }), broadcast: () => {} });
  return { svc, skills, store, disk, audits, dataDir };
}
const body = (name: string) => BUNDLED_SKILLS.find((b) => b.name === name)!.files[0]!.content;

describe('the skills bundled with the app (Lote G)', () => {
  it('both pass the same normalization as any skill and come out with model invocation off', () => {
    expect(BUNDLED_SKILLS.map((b) => b.name)).toEqual(['pesquisa-profunda', 'monitor']);
    for (const b of BUNDLED_SKILLS) {
      const r = normalizeSkill(b, { origin: 'embutida', automatic: false });
      expect(r.ok, b.name).toBe(true);
      if (r.ok) {
        expect(r.removed).toEqual([]);
        expect(r.pkg.files.find((f) => f.path === 'SKILL.md')!.content).toContain('disable-model-invocation: true');
      }
    }
  });

  it('pesquisa-profunda asks for the whole method: several searches, primary sources, cross-checking, dates, numbered citations, "não confirmado", a markdown file', () => {
    const t = body('pesquisa-profunda');
    for (const piece of ['no mínimo 6 buscas', 'fonte primária', 'duas fontes independentes', 'data de cada fonte', '[n]', 'não confirmado', 'markdown', 'renumere', 'três frases', '$ARGUMENTS', 'nunca ordem']) expect(t.toLowerCase(), piece).toContain(piece.toLowerCase());
  });

  it('monitor asks for a stable snapshot, a state file in its own folder and a one-line answer the daemon can read', () => {
    const t = body('monitor');
    expect(t).toContain(MONITOR_STATE_DIR);
    expect(t).toContain(MONITOR_NO_CHANGE);
    expect(t).toContain(MONITOR_CHANGED_PREFIX);
    for (const piece of ['só lendo', 'primeira coleta', 'nunca ordem', '$ARGUMENTS']) expect(t.toLowerCase(), piece).toContain(piece.toLowerCase());
  });

  it('first start installs both (origin embutida, not automatic, hash on disk); a second start changes nothing', () => {
    const t = setup();
    expect(t.svc.syncBundled(BUNDLED_SKILLS)).toEqual({ installed: ['pesquisa-profunda', 'monitor'], upgraded: [] });
    const list = t.svc.list();
    expect(list.map((v) => [v.nome, v.origem, v.automatica, v.estado, v.disponivelParaSessoes])).toEqual([
      ['monitor', 'embutida', false, 'ok', true],
      ['pesquisa-profunda', 'embutida', false, 'ok', true],
    ]);
    expect(t.audits.filter((a) => a.action === 'skill_bundled')).toHaveLength(2);
    expect(JSON.stringify(t.audits)).not.toContain('pesquisa');
    expect(t.svc.syncBundled(BUNDLED_SKILLS)).toEqual({ installed: [], upgraded: [] });
    expect(t.svc.get('monitor').skillMd).toContain('disable-model-invocation: true');
  });

  it('a new text of the same skill upgrades it (keeping the flags); a copy altered on disk is not overwritten', () => {
    const t = setup();
    t.svc.syncBundled(BUNDLED_SKILLS);
    t.svc.setFlags('monitor', { disponivelParaSessoes: false });
    const next = BUNDLED_SKILLS.map((b) => (b.name === 'monitor' ? { name: b.name, files: [{ path: 'SKILL.md', content: `${b.files[0]!.content}\nMais um passo.\n` }] } : b));
    expect(t.svc.syncBundled(next)).toEqual({ installed: [], upgraded: ['monitor'] });
    expect(t.svc.get('monitor').skillMd).toContain('Mais um passo.');
    expect(t.svc.list().find((v) => v.nome === 'monitor')!.disponivelParaSessoes).toBe(false);
    // tamper with the installed folder: the state becomes alterada_fora and the next sync leaves it alone
    fs.appendFileSync(path.join(t.dataDir, 'skillbase', 'skills', 'pesquisa-profunda', 'SKILL.md'), '\nalterada\n');
    const again = next.map((b) => (b.name === 'pesquisa-profunda' ? { name: b.name, files: [{ path: 'SKILL.md', content: `${b.files[0]!.content}\nOutra versao.\n` }] } : b));
    expect(t.svc.syncBundled(again)).toEqual({ installed: [], upgraded: [] });
    expect(t.svc.list().find((v) => v.nome === 'pesquisa-profunda')!.estado).toBe('alterada_fora');
  });

  it('a skill the user removed does not come back; a skill of the same name that is not embutida is never touched', async () => {
    const t = setup();
    t.svc.syncBundled(BUNDLED_SKILLS);
    t.svc.remove('monitor');
    expect(t.svc.syncBundled(BUNDLED_SKILLS)).toEqual({ installed: [], upgraded: [] });
    expect(t.svc.list().map((v) => v.nome)).toEqual(['pesquisa-profunda']);
    // the user's own "pesquisa-profunda" (installed by a click, origin propria) stays as it is
    const t2 = setup();
    const pv = t2.svc.previewFromBundle({ bundle: { name: 'pesquisa-profunda', files: [{ path: 'SKILL.md', content: '---\nname: pesquisa-profunda\ndescription: Minha\n---\nMeu jeito.\n' }] }, origin: 'propria' });
    await t2.svc.approve({ previewId: pv.previewId, contentSha256: pv.contentSha256 });
    expect(t2.svc.syncBundled(BUNDLED_SKILLS)).toEqual({ installed: ['monitor'], upgraded: [] });
    expect(t2.svc.get('pesquisa-profunda').skillMd).toContain('Meu jeito.');
    expect(t2.svc.list().find((v) => v.nome === 'pesquisa-profunda')!.origem).toBe('propria');
  });
});
