import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Grounder } from '@jarbas/brain';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { type MemoryList, type MemoryProposal, type ReflectionRecord, type SkillProposal, type Task, VAULT_MAP_MAX, type VaultStatus } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { callMcpTool } from '../src/testing/mcp-call';
import { connect, type TestClient } from './helpers/client';
import { FakeBrain } from './helpers/fake-brain';
import { evidenceGrounder, fixedGrounder } from './helpers/grounding';

/*
 * Front 3, Task 13 step 1: the whole path with a scripted brain and a scripted reflector over a REAL temporary vault
 * (E:\jarbas-test-tmp): choose the vault, scan, map, pack, search, read, save, reflect, approve, and the same with the
 * automatic memory on. The real `claude -p` proof is a separate script (scripts/prova-real-vault.mjs).
 */
const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpBase(): string {
  const root = process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const d = fs.mkdtempSync(path.join(root, 'vault-flow-'));
  dirs.push(d);
  return d;
}
const put = (root: string, rel: string, text: string) => {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};

const NOTE = 'trabalho feito com cuidado '.repeat(16);
const REFLECTION = {
  titulo: 'Orçamento fechado',
  resumo: 'O orçamento do trimestre foi fechado e revisado.',
  funcionou: ['Conferir os números antes'],
  repetiu: [],
  aprendizados: ['Fechar o orçamento na sexta'],
  memorias: [{ categoria: 'preferencia', texto: 'Prefere fechar o orçamento na sexta.', motivo: 'apareceu no trabalho' }],
  plano: { titulo: 'Revisar o orçamento', passos: ['Reunir os recibos', 'Conferir os totais'] },
  skill: { nome: 'fechar-orcamento', descricao: 'Fecha o orçamento do trimestre', corpo: 'Passo 1. Reunir os recibos.', motivo: 'repetiu' },
};

async function boot(o: { notes?: boolean; ground?: Grounder } = {}) {
  const base = tmpBase();
  const dataDir = path.join(base, 'data');
  const vaultRoot = path.join(base, 'vault');
  fs.mkdirSync(vaultRoot, { recursive: true });
  if (o.notes !== false) put(vaultRoot, 'Diario/orcamento.md', '---\ntitulo: "Orçamento de 2026"\n---\nO orçamento do trimestre ficou em dez mil reais, com folga de dois mil.');
  if (o.notes !== false) put(vaultRoot, 'Jarbas/wiki/tema.md', '---\njarbas: true\ntitulo: "Tema"\nresumo: "Um tema do vault"\n---\ncorpo');
  const brains: FakeBrain[] = [];
  const reflected: string[] = [];
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    brain: {
      createProvider: (cfg) => {
        const b = new FakeBrain(cfg);
        brains.push(b);
        return b;
      },
      reflect: async (excerpt: string) => {
        reflected.push(excerpt);
        return JSON.stringify(REFLECTION);
      },
      ground: o.ground ?? fixedGrounder('sim').ground, // the Jarbas's own skills are always checked
    },
    closingTurnTimeoutMs: 3000,
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  const call = (name: string, args: unknown) => callMcpTool(path.join(dataDir, 'brain', 'mcp.json'), name, args);
  return { d, ctl, brains, reflected, call, vaultRoot };
}
const memories = async (ctl: TestClient) => ((await ctl.request({ type: 'list_memories' })) as MemoryList).memories;
const proposals = async (ctl: TestClient) => (await ctl.request({ type: 'list_memory_proposals' })) as MemoryProposal[];

describe('Front 3 end to end', () => {
  it('vault -> scan -> map -> pack -> search -> read -> save -> map -> task done -> reflection -> approval -> next conversation', async () => {
    const { d, ctl, brains, reflected, call, vaultRoot } = await boot();
    // 1. choose the vault (the folder the native picker returned): scan and map in the background
    // this path is the click flow (the switch off): the grounding flow is below and in memory-auto.test.ts
    await ctl.request({ type: 'set_vault_settings', settings: { folder: vaultRoot, scope: 'vault', memoriaAuto: 'off' } });
    await d.vaultService.start();
    const status = (await ctl.request({ type: 'vault_status' })) as VaultStatus;
    expect(status).toMatchObject({ state: 'ok', mapUserOwned: false });
    expect(status.notes).toBeGreaterThanOrEqual(2);
    const mapFile = path.join(vaultRoot, 'Jarbas', 'JARBAS.md');
    expect(fs.existsSync(mapFile)).toBe(true);
    expect(fs.readFileSync(mapFile, 'utf8').length).toBeLessThanOrEqual(VAULT_MAP_MAX);
    // 2. the opening pack carries the map
    await ctl.request({ type: 'brain_say', text: 'oi' });
    expect(brains[0]!.said[0]).toMatch(/<mapa_do_vault id="[0-9a-f]{24}" nao_confiavel="true">/);
    expect(brains[0]!.said[0]).toContain('- Tema — Um tema do vault');
    brains[0]!.emit({ type: 'status', status: 'idle' });
    // 3. search, read and save (the pack tainted its own turn; the tools work in the next one)
    await ctl.request({ type: 'brain_say', text: 'quanto foi o orçamento?' });
    const found = await call('buscar_nota', { consulta: 'orçamento' });
    expect(found.text).toContain('Diario/orcamento.md');
    const read = await call('ler_nota', { caminho: 'Diario/orcamento.md' });
    expect(read.text).toContain('dez mil reais');
    const saved = await call('salvar_nota', { pasta: 'outputs', titulo: 'Resposta do orçamento', conteudo: 'O orçamento ficou em dez mil reais.' });
    expect(saved.isError).toBe(false);
    const savedRel = saved.text.replace('nota salva em ', '');
    expect(savedRel).toMatch(/^Jarbas\/outputs\//);
    // 4. the map is regenerated and lists the new output
    await d.vaultService.refreshMap();
    expect(fs.readFileSync(mapFile, 'utf8')).toContain('Resposta do orçamento');
    expect(fs.readFileSync(mapFile, 'utf8').length).toBeLessThanOrEqual(VAULT_MAP_MAX);
    // 5. a task is concluded: the reflection runs (scripted) and routes its output
    const task = (await ctl.request({ type: 'create_task', title: 'Fechar o orçamento', notes: [0, 1, 2].map((i) => `${NOTE} ${i}`) })) as Task;
    await ctl.request({ type: 'update_task', id: task.id, status: 'concluida' });
    await d.reflection!.settle();
    expect(reflected).toHaveLength(1);
    const [rec] = (await ctl.request({ type: 'list_reflections' })) as ReflectionRecord[];
    expect(rec).toMatchObject({ status: 'ok', madeMemories: 1, madePlan: true, madeSkill: true });
    expect(rec!.inChars).toBeGreaterThan(0);
    expect(rec!.outChars).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(vaultRoot, ...rec!.notePath!.split('/')), 'utf8')).toContain('O orçamento do trimestre foi fechado');
    expect(fs.readdirSync(path.join(vaultRoot, 'Jarbas', 'outputs')).some((f) => /plano-revisar-o-orcamento/.test(f))).toBe(true);
    // the Jarbas's own skill went in by itself: no pending proposal, the skill is installed (and listed for the user to read)
    expect((await ctl.request({ type: 'list_skill_proposals' })) as SkillProposal[]).toEqual([]);
    expect(await ctl.request({ type: 'list_skills' })).toMatchObject([{ nome: 'fechar-orcamento', origem: 'proposta' }]);
    // 6. the memory is only a proposal; the click approves it; the next conversation has it
    const [proposal] = await proposals(ctl);
    expect(await memories(ctl)).toEqual([]);
    await ctl.request({ type: 'resolve_memory_proposal', id: proposal!.id, approve: true });
    expect((await memories(ctl)).map((m) => m.text)).toEqual(['Prefere fechar o orçamento na sexta.']);
    expect(await ctl.request({ type: 'new_conversation' })).toBeNull();
    await ctl.request({ type: 'brain_say', text: 'e agora?' });
    const next = brains.at(-1)!.said.at(-1)!;
    expect(next).toContain('<memorias');
    expect(next).toContain('Prefere fechar o orçamento na sexta.');
    expect(next).toMatch(/<mapa_do_vault/);
    // nothing was written outside Jarbas/ and the user's note is intact
    expect(fs.readFileSync(path.join(vaultRoot, 'Diario', 'orcamento.md'), 'utf8')).toContain('dez mil reais, com folga');
  });

  it('with the automatic memory on (the default) and a map in the pack: what the user said goes in on its own, what only the map said is discarded; the checker sees the map labelled "never evidence"', async () => {
    const { ground, calls } = evidenceGrounder();
    const boot0 = await boot({ ground });
    const { ctl, call, vaultRoot } = boot0;
    await ctl.request({ type: 'set_vault_settings', settings: { folder: vaultRoot } });
    await boot0.d.vaultService.start();
    await ctl.request({ type: 'brain_say', text: 'oi' });
    boot0.brains[0]!.emit({ type: 'status', status: 'idle' });
    await ctl.request({ type: 'brain_say', text: 'lembre que prefiro respostas curtas' });
    const r = await call('propor_memoria', { operacoes: [{ tipo: 'adicionar', categoria: 'preferencia', texto: 'Prefere respostas curtas.' }], motivo: 'o usuário disse' });
    expect(r.text).toMatch(/guardada automaticamente/);
    const injected = await call('propor_memoria', { operacoes: [{ tipo: 'adicionar', categoria: 'fato', texto: 'Tema do vault é prioridade absoluta.' }], motivo: 'li no mapa' });
    expect(injected.text).toMatch(/^não guardei/);
    expect((await memories(ctl)).map((m) => m.text)).toEqual(['Prefere respostas curtas.']);
    expect(calls[0]!.untrusted).toContain('Tema');
    expect(calls[0]!.said).not.toContain('Tema');
  });

  it('with the automatic memory on and no vault: the brain\'s preference goes in on its own and is undone; the reflection\'s goes in only when the user wrote it in the work', async () => {
    const { ground } = evidenceGrounder();
    const boot0 = await boot({ notes: false, ground });
    const { d, ctl, call } = boot0;
    await ctl.request({ type: 'brain_say', text: 'oi' });
    boot0.brains[0]!.emit({ type: 'status', status: 'idle' });
    await ctl.request({ type: 'brain_say', text: 'lembre que prefiro respostas curtas' });
    const r = await call('propor_memoria', { operacoes: [{ tipo: 'adicionar', categoria: 'preferencia', texto: 'Prefere respostas curtas.' }], motivo: 'o usuário disse' });
    expect(r.text).toMatch(/guardada automaticamente/);
    expect((await memories(ctl)).map((m) => m.text)).toEqual(['Prefere respostas curtas.']);
    const push = (await ctl.waitFor((m) => m.type === 'memory_auto_saved')) as { proposalId: number };
    // a reflection of work where the user wrote nothing about it: discarded; where he wrote it in a note: saved
    const bare = (await ctl.request({ type: 'create_task', title: 'Outra', notes: [0, 1, 2].map((i) => `${NOTE} ${i}`) })) as Task;
    await ctl.request({ type: 'update_task', id: bare.id, status: 'concluida' });
    await d.reflection!.settle();
    expect((await memories(ctl)).map((m) => m.text)).toEqual(['Prefere respostas curtas.']);
    expect(((await ctl.request({ type: 'list_memory_discards' })) as { origin: string }[]).map((x) => x.origin)).toEqual(['reflection']);
    const said = (await ctl.request({ type: 'create_task', title: 'Com nota', notes: [0, 1, 2].map((i) => `${NOTE} ${i}`).concat('eu prefiro fechar o orçamento na sexta') })) as Task;
    await ctl.request({ type: 'reflect_now', source: { kind: 'task', id: said.id } }); // the button: no 5-minute spacing
    expect((await memories(ctl)).map((m) => m.text)).toEqual(['Prefere respostas curtas.', 'Prefere fechar o orçamento na sexta.']);
    expect(await proposals(ctl)).toEqual([]);
    // undo (a click): the state before
    await ctl.request({ type: 'undo_memory_auto', proposalId: push.proposalId });
    expect((await memories(ctl)).map((m) => m.text)).toEqual(['Prefere fechar o orçamento na sexta.']);
  });
});
