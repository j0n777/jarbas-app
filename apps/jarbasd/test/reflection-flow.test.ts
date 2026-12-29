import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { MemoryProposal, ReflectionRecord, SkillProposal, Task } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { connect, type TestClient } from './helpers/client';
import { FakeBrain } from './helpers/fake-brain';
import { fixedGrounder } from './helpers/grounding';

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
  const d = fs.mkdtempSync(path.join(root, 'reflect-flow-'));
  dirs.push(d);
  return d;
}

const VALID = {
  titulo: 'Landing publicada',
  resumo: 'A landing foi publicada e testada no ar.',
  funcionou: ['Rodar os testes antes'],
  repetiu: [],
  aprendizados: ['Conferir o deploy'],
  memorias: [{ categoria: 'preferencia', texto: 'Prefere commits pequenos.', motivo: 'apareceu' }],
  plano: { titulo: 'Medir a landing', passos: ['Instalar o pixel', 'Ler os números'] },
  skill: { nome: 'publicar-landing', descricao: 'Publica a landing', corpo: 'Passo 1. Rodar os testes.', motivo: 'repetiu' },
};
const LONG = 'trabalho feito com cuidado '.repeat(40);
const NOTE = 'trabalho feito com cuidado '.repeat(16);

async function boot(reflect = true) {
  const base = tmpBase();
  const vaultRoot = path.join(base, 'vault');
  fs.mkdirSync(vaultRoot);
  const brains: FakeBrain[] = [];
  const calls: string[] = [];
  const d = await startDaemon({
    dataDir: path.join(base, 'data'),
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    brain: {
      ground: fixedGrounder('sim').ground, // the Jarbas's own skills are always checked
      createProvider: (cfg) => {
        const b = new FakeBrain(cfg);
        brains.push(b);
        return b;
      },
      ...(reflect
        ? {
            reflect: async (excerpt: string) => {
              calls.push(excerpt);
              return JSON.stringify(VALID);
            },
          }
        : {}),
    },
    closingTurnTimeoutMs: 3000,
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  // these tests are the click flow (the switch off); the grounded flow is in vault-flow / memory-auto / reflection-service tests
  await ctl.request({ type: 'set_vault_settings', settings: { folder: vaultRoot, scope: 'vault', memoriaAuto: 'off' } });
  return { d, ctl, brains, calls, vaultRoot };
}

const doneTask = async (ctl: TestClient, title = 'Publicar a landing'): Promise<Task> => {
  const t = (await ctl.request({ type: 'create_task', title, notes: [0, 1, 2].map((i) => `${NOTE} ${i}`) })) as Task;
  return (await ctl.request({ type: 'update_task', id: t.id, status: 'concluida' })) as Task;
};

describe('reflection end to end (daemon, scripted reflector, temporary vault)', () => {
  it('a task done becomes a reflection note, a pending memory (switch off), a plan note and a skill the Jarbas installs by itself; the clicks do the rest', async () => {
    const { d, ctl, calls, vaultRoot } = await boot();
    const task = await doneTask(ctl);
    await d.reflection!.settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('Publicar a landing');
    const list = (await ctl.request({ type: 'list_reflections' })) as ReflectionRecord[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'tarefa_concluida', status: 'ok', madeMemories: 1, madePlan: true, madeSkill: true });
    const push = await ctl.waitFor((m) => m.type === 'reflection_update' && m.record.status === 'ok');
    expect(push.type).toBe('reflection_update');
    expect(fs.readFileSync(path.join(vaultRoot, ...list[0]!.notePath!.split('/')), 'utf8')).toContain('A landing foi publicada');
    // the memory is a proposal: nothing is saved until the click
    const proposals = (await ctl.request({ type: 'list_memory_proposals' })) as MemoryProposal[];
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.untrustedContext).toBe(true);
    expect(((await ctl.request({ type: 'list_memories' })) as { memories: unknown[] }).memories).toEqual([]);
    // the skill is the Jarbas's own: installed by itself (no preview, no click), not automatic, with the toast data pushed; the undo removes it
    expect((await ctl.request({ type: 'list_skill_proposals' })) as SkillProposal[]).toEqual([]);
    expect(await ctl.request({ type: 'list_skills' })).toMatchObject([{ nome: 'publicar-landing', origem: 'proposta', automatica: false, estado: 'ok' }]);
    expect(await ctl.waitFor((m) => m.type === 'skill_auto_created')).toMatchObject({ name: 'publicar-landing', kind: 'nova' });
    expect(await ctl.request({ type: 'undo_skill_auto', name: 'publicar-landing' })).toBeNull();
    expect(await ctl.request({ type: 'list_skills' })).toEqual([]);
    // the plan becomes a task only by the click, marked as written from untrusted content
    const made = (await ctl.request({ type: 'create_task_from_reflection', id: list[0]!.id })) as Task;
    expect(made.title).toBe('Medir a landing');
    expect(made.taintedWrite).toBe(true);
    expect(made.card?.proximos_passos).toContain('Instalar o pixel');
    await expect(ctl.request({ type: 'create_task_from_reflection', id: list[0]!.id })).rejects.toThrow(/já virou a tarefa/);
    // the same status again is no transition (the update itself is refused as "nothing to change"): no second reflection
    await expect(ctl.request({ type: 'update_task', id: task.id, status: 'concluida' })).rejects.toThrow(/nada para mudar/);
    await d.reflection!.settle();
    expect(calls).toHaveLength(1);
    // reopening and finishing again is another transition: its own record (here held back by the 5-minute spacing, with a code)
    await ctl.request({ type: 'update_task', id: task.id, status: 'em_andamento' });
    await ctl.request({ type: 'update_task', id: task.id, status: 'concluida' });
    await d.reflection!.settle();
    expect(calls).toHaveLength(1);
    expect(((await ctl.request({ type: 'list_reflections' })) as ReflectionRecord[])[0]).toMatchObject({ status: 'adiada_por_limite', code: 'intervalo' });
    // nothing in this flow touched the autonomy
    expect(JSON.stringify(await ctl.request({ type: 'get_autonomy' }))).not.toContain('autonomo_total');
  });

  it('reflect_now answers the record and respects the daily switch', async () => {
    const { d, ctl, calls } = await boot();
    const t = (await ctl.request({ type: 'create_task', title: 'Outra', notes: [0, 1, 2].map((i) => `${NOTE} ${i}`) })) as Task;
    const rec = (await ctl.request({ type: 'reflect_now', source: { kind: 'task', id: t.id } })) as ReflectionRecord;
    expect(rec).toMatchObject({ kind: 'manual', status: 'ok' });
    expect(calls).toHaveLength(1);
    await ctl.request({ type: 'set_vault_settings', settings: { reflexao: { ligada: false } } });
    await expect(ctl.request({ type: 'reflect_now', source: { kind: 'task', id: t.id } })).rejects.toThrow(/desligada/);
    await d.reflection!.settle();
    expect(calls).toHaveLength(1);
  });

  it('a routine turn that ends reflects (the brain answers a routine message)', async () => {
    const { d, ctl, brains, calls } = await boot();
    await ctl.request({ type: 'brain_say', text: `Rotina da manhã. ${LONG}`, origin: 'routine' });
    brains[0]!.emit({ type: 'text', text: `Resumo da manhã feito. ${LONG}`, final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await new Promise((r) => setTimeout(r, 50));
    await d.reflection!.settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('Pedido da rotina');
    const [rec] = (await ctl.request({ type: 'list_reflections' })) as ReflectionRecord[];
    expect(rec).toMatchObject({ kind: 'rotina_rodada', status: 'ok' });
  });

  it('a typed turn never reflects', async () => {
    const { d, ctl, brains, calls } = await boot();
    await ctl.request({ type: 'brain_say', text: `Pergunta comum. ${LONG}` });
    brains[0]!.emit({ type: 'text', text: `Resposta. ${LONG}`, final: true });
    brains[0]!.emit({ type: 'status', status: 'idle' });
    await new Promise((r) => setTimeout(r, 50));
    await d.reflection!.settle();
    expect(calls).toHaveLength(0);
  });

  it('without a reflector (no claude) the record says indisponivel and everything else works', async () => {
    const { d, ctl } = await boot(false);
    await doneTask(ctl);
    await d.reflection!.settle();
    const [rec] = (await ctl.request({ type: 'list_reflections' })) as ReflectionRecord[];
    expect(rec).toMatchObject({ status: 'indisponivel', code: 'sem_claude' });
  });

  it('only a control client can list reflections, reflect or touch skill proposals', async () => {
    const { d } = await boot();
    const reader = await connect(d.port, d.readToken);
    clients.push(reader);
    for (const req of [
      { type: 'list_reflections' },
      { type: 'reflect_now', source: { kind: 'task', id: 1 } },
      { type: 'create_task_from_reflection', id: 1 },
      { type: 'list_skill_proposals' },
      { type: 'dismiss_skill_proposal', id: 1 },
      { type: 'undo_memory_auto', proposalId: 1 },
    ] as const) {
      await expect(reader.request(req)).rejects.toThrow();
    }
  });

  it('the audit of a whole reflection has codes and counts, never a title, a path or a text', async () => {
    const { d, ctl } = await boot();
    await doneTask(ctl, 'Título secreto da tarefa');
    await d.reflection!.settle();
    const dump = JSON.stringify(d.audit.list(1000).filter((e) => /reflection|vault|memory_proposed/.test(e.action)));
    expect(dump).toContain('reflection_done');
    for (const text of ['Landing publicada', 'Título secreto', 'Prefere commits', 'Medir a landing', 'publicar-landing', 'Jarbas/', 'landing-publicada']) expect(dump).not.toContain(text);
  });
});
