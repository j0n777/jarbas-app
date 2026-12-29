import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { getPlatform } from '@jarbas/platform';
import type { AutonomyState, Project, ServerMessage, SessionInfo, SkillBrowseResult, SkillDetail, SkillPreview, SkillProposal, SkillSourceRecord, SkillView, Task } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudePresetFor } from '../src/agents';
import { type FactoryContext, type RunningDaemon, startDaemon } from '../src/daemon';
import { ScriptedBrainProvider } from '../src/testing/scripted-brain';
import { connect, type TestClient } from './helpers/client';
import { fakeGithub } from './helpers/fake-github';

/*
 * Front 4, Task 13 (automated part): the whole path with a fake claude, a scripted brain and a fake network. The real-claude proof is
 * tools/skills-proof/skills-proof.mjs (run by the supervisor, never here).
 */
const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const NOTE = 'trabalho feito com cuidado '.repeat(16);
const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const gh = (desc: string, body: string) => `---\nname: baixada\ndescription: ${desc}\n---\n${body}\n`;
const draft = (corpo: string) => ({
  titulo: 'Eco',
  resumo: 'Eco escrito e testado.',
  funcionou: ['x'],
  repetiu: [],
  aprendizados: ['y'],
  memorias: [],
  plano: null,
  skill: { nome: 'eco', descricao: 'Ecoa o pedido', corpo, motivo: 'repetiu' },
});

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout: ${what}`);
}

describe('skills, end to end (fake claude, scripted brain, fake network, E:\\jarbas-test-tmp)', () => {
  it('proposal -> preview -> bad hash refused -> install -> plugin dir -> brain run (card) -> routine run -> improvement, history, revert -> GitHub source -> manual update -> remove', async () => {
    const root = process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
    fs.mkdirSync(root, { recursive: true });
    const base = fs.mkdtempSync(path.join(root, 'skills-e2e-'));
    dirs.push(base);
    const dataDir = path.join(base, 'data');
    const vaultRoot = path.join(base, 'vault');
    const projectDir = path.join(base, 'proj');
    fs.mkdirSync(vaultRoot);
    fs.mkdirSync(projectDir);

    const repo = {
      refs: { main: SHA_1 },
      trees: { [SHA_1]: [{ path: 'skills/baixada/SKILL.md', size: 80 }], [SHA_2]: [{ path: 'skills/baixada/SKILL.md', size: 90 }] },
      files: { [`${SHA_1}/skills/baixada/SKILL.md`]: gh('Baixada do GitHub', 'Versão um.'), [`${SHA_2}/skills/baixada/SKILL.md`]: gh('Baixada do GitHub', 'Versão um.\nVersão dois.') } as Record<string, string>,
    };
    const fake = fakeGithub(repo);
    const fetchSpy = vi.fn(fake.impl);
    let answer: unknown = draft('Repita o pedido do usuário.');
    let factoryCtx: FactoryContext | undefined;
    const d = await startDaemon({
      dataDir,
      factories: (ctx) => {
        factoryCtx = ctx;
        ctx.skillsSupported = true;
        return { pty: new FakeAdapterFactory({ echo: true }) };
      },
      brain: { createProvider: (cfg) => new ScriptedBrainProvider(cfg), reflect: async () => JSON.stringify(answer) },
      skillsTesting: { fetch: fetchSpy, autoInstall: false },
      closingTurnTimeoutMs: 3000,
    });
    daemons.push(d);
    const ctl = await connect(d.port, d.controlToken);
    clients.push(ctl);
    await ctl.request({ type: 'set_vault_settings', settings: { folder: vaultRoot, scope: 'vault' } });
    const project = (await ctl.request({ type: 'register_project', root: projectDir, name: 'proj' })) as Project;
    await ctl.request({ type: 'set_rules', projectRoot: project.root, allowCommands: ['pnpm test'] });
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'perguntar' });
    const snap = async () => JSON.stringify([await ctl.request({ type: 'get_autonomy' }), await ctl.request({ type: 'get_rules', projectRoot: project.root }), await ctl.request({ type: 'list_projects' })]);
    const before = await snap();
    const autonomy = (await ctl.request({ type: 'get_autonomy' })) as AutonomyState;
    expect(autonomy.global).toBe('perguntar');

    const reflectOn = async (corpo: string): Promise<SkillProposal> => {
      answer = draft(corpo);
      const t = (await ctl.request({ type: 'create_task', title: `Eco ${corpo.length}`, notes: [0, 1, 2].map((i) => `${NOTE} ${i}`) })) as Task;
      await ctl.request({ type: 'reflect_now', source: { kind: 'task', id: t.id } });
      await d.reflection!.settle();
      const list = (await ctl.request({ type: 'list_skill_proposals' })) as SkillProposal[];
      return list.at(-1)!;
    };
    const approve = (pv: SkillPreview) => ctl.request({ type: 'skill_approve', previewId: pv.previewId, contentSha256: pv.contentSha256 }) as Promise<SkillView>;
    const skillFile = path.join(dataDir, 'skillbase', 'skills', 'eco', 'SKILL.md');

    // 1. a pending proposal; nothing is installed and the network is untouched
    const first = await reflectOn('Repita o pedido do usuário.');
    expect(first).toMatchObject({ name: 'eco', status: 'pendente', kind: 'nova' });
    expect(await ctl.request({ type: 'list_skills' })).toEqual([]);

    // 2. preview shows the whole text; a wrong hash installs nothing; the right one installs exactly the previewed bytes
    const v1 = (await ctl.request({ type: 'preview_skill_proposal', id: first.id })) as SkillPreview;
    expect(v1.skillMdFinal).toContain('Repita o pedido do usuário.');
    await expect(ctl.request({ type: 'skill_approve', previewId: v1.previewId, contentSha256: `${v1.contentSha256[0] === '0' ? '1' : '0'}${v1.contentSha256.slice(1)}` })).rejects.toThrow(/não é o que foi mostrado/);
    expect(await ctl.request({ type: 'list_skills' })).toEqual([]);
    await approve(v1);
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(v1.skillMdFinal);
    expect(await ctl.request({ type: 'list_skills' })).toMatchObject([{ nome: 'eco', estado: 'ok', origem: 'proposta', disponivelParaSessoes: true, automatica: false }]);
    expect(((await ctl.request({ type: 'list_skill_proposals' })) as SkillProposal[]).filter((p) => p.status === 'pendente')).toEqual([]);

    // 3. the claude preset now hands the base to the sessions
    const preset = claudePresetFor(factoryCtx!, { skills: true });
    const args = preset.args({ info: { id: 'e2e-1', nodeId: 'local', kind: 'pty', preset: 'claude', projectRoot: projectDir, title: 't', role: 'worker', status: 'starting', createdAt: 1, updatedAt: 1 }, platform: getPlatform(), baseEnv: {} });
    expect(args[args.indexOf('--plugin-dir') + 1]).toBe(path.join(dataDir, 'skillbase').split(path.sep).join('/'));
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');

    // 4. the brain runs it: a card first (level "perguntar"), then the spawn with the prompt the daemon built
    expect(fetchSpy).not.toHaveBeenCalled();
    await ctl.request({ type: 'brain_say', text: `rode a skill: eco @ ${projectDir}` });
    const first4 = (await ctl.waitFor((m: ServerMessage) => m.type === 'brain_request' || (m.type === 'brain_message' && m.final), 10_000)) as ServerMessage;
    if (first4.type === 'brain_message') throw new Error(`brain said: ${first4.text}`);
    const req = first4 as Extract<ServerMessage, { type: 'brain_request' }>;
    expect(req.request.action).toBe('run_skill');
    expect(req.request.summary).toContain('eco');
    expect(req.request.summary).toContain(v1.contentSha256.slice(0, 12));
    expect(req.request.summary).toContain('proj');
    expect(req.request.objetivo).toBe('teste da skill');
    expect(d.manager.list()).toHaveLength(0);
    await ctl.request({ type: 'brain_confirm', requestId: req.request.id, approve: true });
    await until(() => d.manager.list().length === 1, 'brain run spawned');
    const viaBrain = d.manager.list()[0]!;
    expect(viaBrain).toMatchObject({ preset: 'claude', initialPrompt: '/jarbas-skills:eco' });
    expect(await snap()).toBe(before);

    // 5. the routine's action reaches the same spawn (one skill session per project: stop the first)
    await ctl.request({ type: 'stop_session', sessionId: viaBrain.id });
    await until(() => ['stopped', 'done', 'error'].includes(d.manager.get(viaBrain.id)!.status), 'first skill session ended');
    const viaRoutine = (await ctl.request({ type: 'run_skill', name: 'eco', projectRoot: project.root, via: 'rotina' })) as SessionInfo;
    expect(viaRoutine).toMatchObject({ preset: 'claude', initialPrompt: viaBrain.initialPrompt });
    expect(await snap()).toBe(before);
    await ctl.request({ type: 'stop_session', sessionId: viaRoutine.id });
    await until(() => ['stopped', 'done', 'error'].includes(d.manager.get(viaRoutine.id)!.status), 'routine skill session ended');

    // 6. an improvement with the same name: diff, approve, the old version in .history, revert goes through the same preview
    const second = await reflectOn('Repita o pedido do usuário.\nDepois confirme em uma linha.');
    // the proposal learns it is an improvement when it is previewed (the dialog also shows it from the name)
    expect(second).toMatchObject({ name: 'eco', status: 'pendente' });
    const v2 = (await ctl.request({ type: 'preview_skill_proposal', id: second.id })) as SkillPreview;
    expect(v2.kind).toBe('melhoria');
    expect(v2.diff).toContain('+Depois confirme em uma linha.');
    await approve(v2);
    const sha1 = v1.contentSha256.slice(0, 12);
    expect(fs.existsSync(path.join(dataDir, 'skillbase', '.history', 'eco', sha1, 'SKILL.md'))).toBe(true);
    const detail = (await ctl.request({ type: 'get_skill', name: 'eco' })) as SkillDetail;
    expect(detail.historico.map((h) => h.sha12)).toContain(sha1);
    const back = (await ctl.request({ type: 'restore_skill_version', name: 'eco', sha12: sha1 })) as SkillPreview;
    expect(back.diff).toContain('-Depois confirme em uma linha.');
    await approve(back);
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(v1.skillMdFinal);
    expect(await snap()).toBe(before);

    // 7. the network is touched only by the source's clicks
    expect(fetchSpy).not.toHaveBeenCalled();
    const src = (await ctl.request({ type: 'add_skill_source', source: { kind: 'github', owner: 'acme', repo: 'skills', ref: 'main' } })) as SkillSourceRecord;
    expect(fetchSpy).not.toHaveBeenCalled();
    const found = (await ctl.request({ type: 'browse_skill_source', sourceId: src.id })) as SkillBrowseResult;
    expect(found).toMatchObject({ commitSha: SHA_1, items: [{ name: 'baixada' }] });
    const g1 = (await ctl.request({ type: 'preview_skill_from_source', sourceId: src.id, path: found.items[0]!.path, commitSha: found.commitSha })) as SkillPreview;
    expect(g1).toMatchObject({ origem: 'github', fonte: { tipo: 'github', rotulo: `acme/skills@${SHA_1.slice(0, 12)}` } });
    // the server changes the file after the preview: what is installed is what was shown
    repo.files[`${SHA_1}/skills/baixada/SKILL.md`] = gh('Baixada do GitHub', 'TROCADA.');
    await approve(g1);
    expect(fs.readFileSync(path.join(dataDir, 'skillbase', 'skills', 'baixada', 'SKILL.md'), 'utf8')).toBe(g1.skillMdFinal);
    // "Verificar atualização" with a new commit shows the diff; the same commit again would be "sem novidade"
    repo.refs.main = SHA_2;
    const upd = (await ctl.request({ type: 'check_skill_update', name: 'baixada' })) as SkillPreview;
    expect(upd.kind).toBe('melhoria');
    expect(upd.diff).toContain('+Versão dois.');
    expect(upd.fonte?.rotulo).toBe(`acme/skills@${SHA_2.slice(0, 12)}`);
    await approve(upd);
    expect(await ctl.request({ type: 'check_skill_update', name: 'baixada' })).toEqual({ semNovidade: true });
    expect(new Set(fetchSpy.mock.calls.map((c) => new URL(c[0]).hostname))).toEqual(new Set(['api.github.com', 'raw.githubusercontent.com']));

    // 8. remove both: the base is empty again; autonomy, rules and projects never moved; the audit holds codes only
    await ctl.request({ type: 'remove_skill', name: 'baixada' });
    await ctl.request({ type: 'remove_skill', name: 'eco' });
    expect(await ctl.request({ type: 'list_skills' })).toEqual([]);
    expect(fs.readdirSync(path.join(dataDir, 'skillbase', 'skills'))).toEqual([]);
    expect(await snap()).toBe(before);
    const audit = JSON.stringify(d.audit.list().filter((a) => a.action.startsWith('skill_')));
    expect(audit).not.toMatch(/eco|baixada|acme|Versão/);
    expect(audit).toContain('skill_install');
    expect(audit).toContain('skill_run');
    expect(audit).toContain('skill_fetch');
  }, 90_000);
});
