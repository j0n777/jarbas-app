import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConversationRepo, MemoryRepo, ReflectionRepo, SkillProposalRepo, Store, VaultIndexRepo } from '@jarbas/core';
import type { ServerMessage, SessionInfo, Task, TaskDetail } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryService } from '../src/memory-service';
import {
  buildRoutineExcerpt,
  buildSessionExcerpt,
  buildTaskExcerpt,
  REFLECTION_DAILY_CHARS,
  REFLECTION_MIN_CHARS,
  REFLECTION_SPACING_MS,
  ReflectionService,
  renderReflectionNote,
} from '../src/reflection-service';
import { VaultService } from '../src/vault-service';

const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpBase(): string {
  const root = process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\jarbas-test-tmp' : os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const d = fs.mkdtempSync(path.join(root, 'reflect-'));
  dirs.push(d);
  return d;
}

const LONG = 'trabalho feito com cuidado '.repeat(60);
const VALID = {
  titulo: 'Landing publicada',
  resumo: 'A landing foi publicada e testada no ar.',
  funcionou: ['Rodar os testes antes'],
  repetiu: ['Publicar a landing do zero'],
  aprendizados: ['Conferir o deploy no fim'],
  memorias: [{ categoria: 'preferencia', texto: 'Prefere commits pequenos.', motivo: 'apareceu na sessão' }],
  plano: { titulo: 'Medir a landing', passos: ['Instalar o pixel', 'Ler os números'] },
  skill: { nome: 'publicar-landing', descricao: 'Publica a landing', corpo: 'Passo 1. Rodar os testes.', motivo: 'repetiu 3 vezes' },
};

function task(id: number, extra: Partial<Task> = {}): Task {
  return {
    id,
    title: `Tarefa ${id}`,
    projectRoot: null,
    cwd: null,
    branch: null,
    status: 'concluida',
    summary: '',
    card: null,
    createdAt: 1,
    updatedAt: 2,
    startedAt: 1000,
    doneAt: 1000 + 90 * 60_000,
    cancelledAt: null,
    archivedAt: null,
    lastActivityAt: 2,
    sessionIds: [],
    ...extra,
  };
}

async function setup(o: { vault?: boolean; reflector?: 'ok' | 'none' | 'throws' | 'invalid'; script?: (excerpt: string) => string; settings?: Parameters<VaultService['setSettings']>[0]; grounder?: ConstructorParameters<typeof MemoryService>[0]['grounder'] } = {}) {
  const base = tmpBase();
  const root = path.join(base, 'vault');
  fs.mkdirSync(root);
  const store = Store.open(':memory:');
  stores.push(store);
  let t = new Date(2026, 10, 23, 10, 0, 0).getTime();
  const now = () => t;
  const audit: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const pushes: ServerMessage[] = [];
  const vault = new VaultService({ store, index: new VaultIndexRepo(store), protectedPaths: [path.join(base, 'data')], now, audit: (actor, action, detail) => audit.push({ actor, action, detail }) });
  // most of these tests are about the proposals (the switch off: a pending card); the grounded flow has its own tests below
  if (o.vault !== false) vault.setSettings({ folder: root, scope: 'vault', memoriaAuto: 'off', ...(o.settings ?? {}) });
  else vault.setSettings({ memoriaAuto: 'off', ...(o.settings ?? {}) });
  const memories = new MemoryRepo(store, { now });
  const conversations = new ConversationRepo(store, { now });
  const memory = new MemoryService({
    memories,
    conversations,
    broadcast: (m) => pushes.push(m),
    audit: (actor, action, detail) => audit.push({ actor, action, detail }),
    now,
    autoMode: () => vault.settings().memoriaAuto,
    ...(o.grounder ? { grounder: o.grounder } : {}),
  });
  const reflections = new ReflectionRepo(store, { now });
  const skills = new SkillProposalRepo(store, { now });
  const calls: { excerpt: string; model: string | undefined }[] = [];
  const reflector =
    o.reflector === 'none'
      ? undefined
      : async (excerpt: string, cfg: { workDir: string; model?: string }) => {
          calls.push({ excerpt, model: cfg.model });
          if (o.reflector === 'throws') throw new Error('claude caiu');
          if (o.reflector === 'invalid') return '{"titulo":"x"}';
          return o.script ? o.script(excerpt) : JSON.stringify(VALID);
        };
  const listeners: ((s: SessionInfo) => void)[] = [];
  const sessionsInfo = new Map<string, SessionInfo>();
  const toolUses = new Map<string, number>();
  const created: { title: string; tainted: boolean | undefined; card?: string }[] = [];
  const taskOfSession = new Map<string, number>();
  const tasksById = new Map<number, TaskDetail>();
  tasksById.set(12, { task: task(12), notes: [{ id: 1, taskId: 12, ts: 5, author: 'user', text: LONG }] });
  const svc = new ReflectionService({
    reflections,
    skills,
    vault,
    memory,
    conversations,
    sessions: {
      get: (id) => sessionsInfo.get(id),
      readSession: (id) => ({ output: `saída da sessão ${id}\n${LONG}`, title: `Sessão ${id}`, preset: 'claude', status: 'stopped' }),
      toolUseCount: (id) => toolUses.get(id) ?? 0,
      onSessionUpdate: (l) => {
        listeners.push(l);
        return () => void listeners.splice(listeners.indexOf(l), 1);
      },
    },
    tasks: {
      get: (id) => {
        const d = tasksById.get(id);
        if (!d) throw new Error('não existe');
        return d;
      },
      create: (_by, input, opts) => {
        created.push({ title: input.title, tainted: opts?.taintedWrite });
        const nt = task(100 + created.length, { title: input.title, status: 'a_fazer', ...(opts?.taintedWrite ? { taintedWrite: true as const } : {}) });
        tasksById.set(nt.id, { task: nt, notes: [] });
        return nt;
      },
      update: (_by, id, patch, opts) => {
        created[created.length - 1]!.card = patch.card?.proximos_passos;
        const cur = tasksById.get(id)!.task;
        return { ...cur, ...(opts?.taintedWrite ? { taintedWrite: true as const } : {}) };
      },
      taskOfSession: (sid) => taskOfSession.get(sid),
    },
    reflector: () => reflector,
    workDir: () => base,
    broadcast: (m) => pushes.push(m),
    audit: (actor, action, detail) => audit.push({ actor, action, detail }),
    log: () => {},
    now,
  });
  svc.start();
  const session = (id: string, over: Partial<SessionInfo> = {}): SessionInfo => ({
    id,
    nodeId: 'n',
    role: 'worker',
    status: 'stopped',
    kind: 'claude',
    preset: 'claude',
    projectRoot: 'C:\\p',
    title: `Sessão ${id}`,
    createdAt: 0,
    updatedAt: 20 * 60_000,
    ...over,
  });
  return {
    svc,
    vault,
    store,
    root,
    base,
    memories,
    memory,
    reflections,
    skills,
    calls,
    audit,
    pushes,
    created,
    advance: (ms: number) => void (t += ms),
    session,
    emit: (s: SessionInfo) => listeners.forEach((l) => l(s)),
    setTools: (id: string, n: number) => toolUses.set(id, n),
    link: (sid: string, tid: number) => taskOfSession.set(sid, tid),
    addSession: (s: SessionInfo) => sessionsInfo.set(s.id, s),
    conversations,
    tasks: tasksById,
  };
}

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

describe('excerpt builders', () => {
  it('a task excerpt is bounded to 16 KB, keeps the card and the last 20 notes, caps session output and redacts secrets', () => {
    const notes = Array.from({ length: 30 }, (_, i) => ({ id: i, taskId: 1, ts: i, author: 'jarbas' as const, text: `nota ${i} ${'x'.repeat(300)}` }));
    const ex = buildTaskExcerpt({
      task: task(1, { card: { objetivo: 'Publicar', decisoes: '', progresso: '', proximos_passos: 'Medir' } }),
      notes,
      sessions: [{ title: 'S', preset: 'claude', status: 'stopped', output: `${'saida '.repeat(5000)} sk-ant-api03-${'k'.repeat(40)}` }],
    });
    expect(ex.text.length).toBeLessThanOrEqual(16 * 1024);
    expect(ex.text).toContain('objetivo: Publicar');
    expect(ex.text).toContain('nota 29');
    expect(ex.text).not.toContain('nota 5 ');
    expect(ex.text).toContain('Duração: 90 min');
    expect(ex.onlyUserInput).toBe(false);
    const withKey = buildTaskExcerpt({ task: task(1), notes: [{ id: 1, taskId: 1, ts: 1, author: 'user', text: `a chave é sk-ant-api03-${'k'.repeat(40)}` }], sessions: [] });
    expect(withKey.text).not.toContain('sk-ant-api03');
  });

  it('session and routine excerpts are bounded and never claim user-only input', () => {
    expect(buildSessionExcerpt({ title: 'T', preset: 'claude', minutes: 12, output: 'y'.repeat(50_000) }).text.length).toBeLessThanOrEqual(16 * 1024);
    const r = buildRoutineExcerpt({ messages: [{ role: 'user', text: 'rotina' }, { role: 'jarbas', text: 'feito' }] });
    expect(r.text).toContain('Pedido da rotina');
    expect(r.onlyUserInput).toBe(false);
  });
});

describe('reflection triggers (D5)', () => {
  it('a done task reflects once; the same source never reflects twice; a re-closed task gets its own record', async () => {
    const t = await setup();
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.calls).toHaveLength(1);
    expect(t.reflections.byKey('tarefa:12:concluida')).toMatchObject({ status: 'ok' });
    t.advance(REFLECTION_SPACING_MS + 1);
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.reflections.byKey('tarefa:12:concluida:2')).toMatchObject({ status: 'ok' });
    expect(t.calls).toHaveLength(2);
  });

  it('a stopped session reflects once even if the update repeats; brain sessions, short ones, ones with few tools and sessions of a reflected task do not', async () => {
    const t = await setup();
    const s = t.session('s1');
    t.setTools('s1', 5);
    t.emit(s);
    t.emit(s);
    await t.svc.settle();
    expect(t.calls).toHaveLength(1);
    expect(t.reflections.byKey('sessao:s1:fim')).toMatchObject({ status: 'ok', kind: 'sessao_encerrada' });
    t.advance(REFLECTION_SPACING_MS + 1);
    t.setTools('b', 9);
    t.emit(t.session('b', { role: 'brain' }));
    t.setTools('short', 9);
    t.emit(t.session('short', { updatedAt: 5 * 60_000 }));
    t.setTools('few', 2);
    t.emit(t.session('few'));
    t.setTools('running', 9);
    t.emit(t.session('running', { status: 'running' }));
    // a session of a task that was already reflected is covered by it
    t.svc.onTaskDone(12);
    await t.svc.settle();
    t.advance(REFLECTION_SPACING_MS + 1);
    t.link('linked', 12);
    t.setTools('linked', 9);
    t.emit(t.session('linked'));
    await t.svc.settle();
    expect(t.calls).toHaveLength(2); // s1 and task 12 only
    expect(t.reflections.list().map((r) => r.sourceKey).sort()).toEqual(['sessao:s1:fim', 'tarefa:12:concluida']);
  });

  it('a routine turn reflects once per day and text; failed or other-origin turns never', async () => {
    const t = await setup();
    const conv = t.conversations.ensureOpen();
    t.conversations.addMessage(conv.id, 'user', `Rotina da manhã: ${LONG}`);
    t.conversations.addMessage(conv.id, 'jarbas', 'Fiz o resumo da manhã.');
    t.svc.onTurn({ origin: 'typed', ok: true });
    t.svc.onTurn({ origin: 'routine', ok: false });
    t.svc.onTurn(undefined);
    await t.svc.settle();
    expect(t.calls).toHaveLength(0);
    t.svc.onTurn({ origin: 'routine', ok: true });
    await t.svc.settle();
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.excerpt).toContain('Rotina da manhã');
    t.advance(REFLECTION_SPACING_MS + 1);
    t.svc.onTurn({ origin: 'routine', ok: true });
    await t.svc.settle();
    expect(t.calls).toHaveLength(1);
    expect(t.reflections.list()[0]).toMatchObject({ kind: 'rotina_rodada', status: 'ok' });
  });

  it('the manual trigger ignores only the spacing', async () => {
    const t = await setup();
    t.svc.onTaskDone(12);
    await t.svc.settle();
    t.addSession(t.session('s9'));
    const a = await t.svc.reflectNow({ kind: 'task', id: 12 });
    expect(a).toMatchObject({ status: 'ok', kind: 'manual' });
    const b = await t.svc.reflectNow({ kind: 'session', id: 's9' });
    expect(b.status).toBe('ok');
    expect(t.calls).toHaveLength(3);
    await expect(t.svc.reflectNow({ kind: 'task', id: 999 })).rejects.toThrow(/não existe/);
    await expect(t.svc.reflectNow({ kind: 'session', id: 'nope' })).rejects.toThrow(/não existe/);
  });
});

describe('reflection limits and failure modes (D5, D8)', () => {
  it('the spacing: a second automatic call within 5 minutes is recorded as adiada_por_limite (intervalo), not retried', async () => {
    const t = await setup();
    t.svc.onTaskDone(12);
    await t.svc.settle();
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.calls).toHaveLength(1);
    expect(t.reflections.byKey('tarefa:12:concluida:2')).toMatchObject({ status: 'adiada_por_limite', code: 'intervalo' });
    t.advance(60 * REFLECTION_SPACING_MS);
    await t.svc.settle();
    expect(t.calls).toHaveLength(1);
  });

  it('the 7th reflection of the day is adiada_por_limite; the next day it works again', async () => {
    const t = await setup();
    for (let i = 0; i < 6; i++) {
      t.svc.onTaskDone(12);
      await t.svc.settle();
      t.advance(REFLECTION_SPACING_MS + 1);
    }
    expect(t.calls).toHaveLength(6);
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.calls).toHaveLength(6);
    expect(t.reflections.list()[0]).toMatchObject({ status: 'adiada_por_limite', code: 'limite_diario' });
    // the button respects the daily ceiling too
    expect(await t.svc.reflectNow({ kind: 'task', id: 12 })).toMatchObject({ status: 'adiada_por_limite', code: 'limite_diario' });
    t.advance(24 * 3600_000);
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.calls).toHaveLength(7);
  });

  it('maxPorDia from the settings is the ceiling', async () => {
    const t = await setup({ settings: { reflexao: { maxPorDia: 1 } } });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    t.advance(REFLECTION_SPACING_MS + 1);
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.calls).toHaveLength(1);
    expect(t.reflections.byKey('tarefa:12:concluida:2')).toMatchObject({ code: 'limite_diario' });
  });

  it('the input characters of the day are capped at 120 000', async () => {
    const t = await setup();
    // pre-load the day with a big call
    const { record } = t.reflections.begin('antes', 'manual', REFLECTION_DAILY_CHARS - 100);
    t.reflections.finish(record.id, 'ok');
    t.advance(REFLECTION_SPACING_MS + 1);
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.calls).toHaveLength(0);
    expect(t.reflections.byKey('tarefa:12:concluida')).toMatchObject({ status: 'adiada_por_limite', code: 'limite_caracteres' });
  });

  it('too little input is ignorada (entrada_curta) with no call; an unknown task leaves no record', async () => {
    const t = await setup();
    t.tasks.set(13, { task: task(13), notes: [] });
    t.svc.onTaskDone(13);
    await t.svc.settle();
    expect(t.calls).toHaveLength(0);
    expect(t.reflections.byKey('tarefa:13:concluida')).toMatchObject({ status: 'ignorada', code: 'entrada_curta' });
    expect(REFLECTION_MIN_CHARS).toBe(600);
    t.svc.onTaskDone(404);
    await t.svc.settle();
    expect(t.reflections.byKey('tarefa:404:concluida')).toBeUndefined();
  });

  it('switched off: no call, no record, and the button says so', async () => {
    const t = await setup({ settings: { reflexao: { ligada: false } } });
    t.svc.onTaskDone(12);
    t.emit(t.session('s1'));
    await t.svc.settle();
    expect(t.calls).toHaveLength(0);
    expect(t.reflections.list()).toEqual([]);
    await expect(t.svc.reflectNow({ kind: 'task', id: 12 })).rejects.toThrow(/desligada/);
  });

  it('no reflector (no claude): indisponivel with a code', async () => {
    const t = await setup({ reflector: 'none' });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.reflections.byKey('tarefa:12:concluida')).toMatchObject({ status: 'indisponivel', code: 'sem_claude' });
  });

  it('a failing reflector is recorded as falhou after exactly one call', async () => {
    const t = await setup({ reflector: 'throws' });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.calls).toHaveLength(1);
    expect(t.reflections.byKey('tarefa:12:concluida')).toMatchObject({ status: 'falhou', code: 'chamada' });
    expect(t.pushes.some((m) => m.type === 'reflection_update' && m.record.status === 'falhou')).toBe(true);
  });

  it('an invalid answer is invalida and writes nothing: no note, no memory, no skill', async () => {
    const t = await setup({ reflector: 'invalid' });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.reflections.byKey('tarefa:12:concluida')).toMatchObject({ status: 'invalida', madeMemories: 0, notePath: null });
    expect(fs.readdirSync(path.join(t.root, 'Jarbas', 'reflexoes'))).toEqual([]);
    expect(fs.readdirSync(path.join(t.root, 'Jarbas', 'outputs'))).toEqual([]);
    expect(t.memories.pending()).toEqual([]);
    expect(t.skills.pending()).toEqual([]);
  });

  it('the model alias comes from the settings (haiku by default; default means none)', async () => {
    const a = await setup();
    a.svc.onTaskDone(12);
    await a.svc.settle();
    expect(a.calls[0]!.model).toBe('haiku');
    const b = await setup({ settings: { reflexao: { modelo: 'default' } } });
    b.svc.onTaskDone(12);
    await b.svc.settle();
    expect(b.calls[0]!.model).toBeUndefined();
    // an unknown alias is refused when it is set, never silently replaced
    await expect(setup({ settings: { reflexao: { modelo: 'gpt-9' as never } } })).rejects.toThrow(/inválidas/);
  });
});

describe('reflection routing (D5)', () => {
  it('a valid answer: the note, a pending memory, the plan note and a pending skill; nothing is approved or installed', async () => {
    const t = await setup();
    t.svc.onTaskDone(12);
    await t.svc.settle();
    const rec = t.reflections.byKey('tarefa:12:concluida')!;
    expect(rec).toMatchObject({ status: 'ok', code: null, madeMemories: 1, madePlan: true, madeSkill: true, title: 'Landing publicada' });
    expect(rec.notePath).toMatch(/^Jarbas\/reflexoes\/\d{4}-\d{2}-\d{2} landing-publicada\.md$/);
    const note = fs.readFileSync(path.join(t.root, ...rec.notePath!.split('/')), 'utf8');
    expect(note).toContain('jarbas: true');
    expect(note).toContain('## O que foi feito');
    expect(note).toContain('A landing foi publicada');
    expect(note).toContain('- Conferir o deploy no fim');
    expect(note).toMatch(/Prefere commits pequenos\. \(proposta #\d+\)/);
    expect(note).toMatch(/\[\[Jarbas\/outputs\/\d{4}-\d{2}-\d{2} plano-medir-a-landing\]\]/);
    expect(note).toContain('Rascunho guardado como pendente: publicar-landing');
    // the plan note
    const planFiles = fs.readdirSync(path.join(t.root, 'Jarbas', 'outputs'));
    expect(planFiles).toHaveLength(1);
    const plan = fs.readFileSync(path.join(t.root, 'Jarbas', 'outputs', planFiles[0]!), 'utf8');
    expect(plan).toContain('# Plano - Medir a landing');
    expect(plan).toContain('- [ ] Instalar o pixel');
    // the memory is only a proposal (the switch is off here: the click flow)
    expect(t.memories.active()).toEqual([]);
    expect(t.memories.pending()).toHaveLength(1);
    expect(t.pushes.some((m) => m.type === 'memory_auto_saved')).toBe(false);
    // the skill is a pending row, never a file
    expect(t.skills.pending()).toHaveLength(1);
    expect(t.skills.pending()[0]).toMatchObject({ name: 'publicar-landing', status: 'pendente', reflectionId: rec.id });
    const files = walk(t.base).map((f) => path.basename(f).toLowerCase());
    expect(files.filter((f) => f === 'skill.md' || f.endsWith('.skill'))).toEqual([]);
    expect(walk(t.base).filter((f) => /[\\/]skills[\\/]/i.test(f))).toEqual([]);
    // the audit has codes and counts, no text
    const dump = JSON.stringify(t.audit);
    expect(dump).toContain('reflection_done');
    for (const secret of ['Landing publicada', 'Prefere commits', 'Instalar o pixel', 'publicar-landing', 'Jarbas/']) expect(dump).not.toContain(secret);
    // nothing about autonomy or approvals
    expect(t.audit.some((a) => /autonomy|approved|aprov/.test(a.action) && a.action !== 'memory_proposed')).toBe(false);
  });

  it('with the automatic memory on, the reflection\'s memory is checked against the user\'s own lines of the work: supported goes in, unsupported is discarded and said so in the note', async () => {
    const seen: { items: unknown[]; userMessages: readonly string[]; untrustedRead: boolean }[] = [];
    const verdict = { v: 'sim' as 'sim' | 'nao' };
    const grounder = {
      check: async (input: { items: readonly unknown[]; userMessages: readonly string[]; untrustedRead: boolean }) => {
        seen.push({ items: [...input.items], userMessages: input.userMessages, untrustedRead: input.untrustedRead });
        return { ok: true as const, verdicts: input.items.map(() => verdict.v), backend: 'claude' as const };
      },
    };
    const yes = await setup({ settings: { memoriaAuto: 'automatica' }, grounder });
    yes.svc.onTaskDone(12);
    await yes.svc.settle();
    expect(yes.memories.active().map((m) => m.text)).toEqual(['Prefere commits pequenos.']);
    expect(yes.pushes.some((m) => m.type === 'memory_auto_saved')).toBe(true);
    // the user's own note of the task is evidence; the session output is not
    expect(seen[0]!.userMessages.join('\n')).toContain('trabalho feito');
    expect(seen[0]!.userMessages.join('\n')).not.toContain('saída da sessão');
    expect(fs.readFileSync(path.join(yes.root, ...yes.reflections.byKey('tarefa:12:concluida')!.notePath!.split('/')), 'utf8')).toContain('guardada automaticamente (proposta #');
    verdict.v = 'nao';
    const no = await setup({ settings: { memoriaAuto: 'automatica' }, grounder });
    no.svc.onTaskDone(12);
    await no.svc.settle();
    expect(no.memories.active()).toEqual([]);
    expect(no.memories.pending()).toEqual([]);
    expect(no.memories.discards().map((d) => d.code)).toEqual(['nao_apoiada']);
    expect(no.reflections.byKey('tarefa:12:concluida')).toMatchObject({ status: 'ok', madeMemories: 0 });
    expect(fs.readFileSync(path.join(no.root, ...no.reflections.byKey('tarefa:12:concluida')!.notePath!.split('/')), 'utf8')).toContain('não guardada: sem apoio nas falas do usuário');
  });

  it('with the automatic memory on and no checker at all, a reflection\'s memory is discarded, never saved', async () => {
    const t = await setup({ settings: { memoriaAuto: 'automatica' } });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    expect(t.memories.active()).toEqual([]);
    expect(t.memories.discards().map((d) => d.code)).toEqual(['sem_verificador']);
  });

  it('injection in the model output is disarmed in the notes: links, embeds, HTML, Templater, dataview', async () => {
    const evil = {
      ...VALID,
      titulo: 'Título [[segredo]] <script>x</script>',
      resumo: 'Veja ![](http://evil.example/p.png) e ![[nota privada]] e <% tp.system.clipboard() %> e `= this.file`',
      funcionou: ['[[Jarbas/wiki/outra]] e <img src=x onerror=y>'],
      repetiu: [],
      aprendizados: ['```dataviewjs\nfoo()\n```'],
      memorias: [],
      plano: { titulo: 'P [[x]]', passos: ['![](http://a.b/c) passo'] },
      skill: null,
    };
    const t = await setup({ script: () => JSON.stringify(evil) });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    const rec = t.reflections.byKey('tarefa:12:concluida')!;
    const note = fs.readFileSync(path.join(t.root, ...rec.notePath!.split('/')), 'utf8');
    for (const bad of ['[[segredo]]', '[[nota privada]]', '[[Jarbas/wiki/outra]]', '![](', '![[', '<script', '<img', '<%', '```dataviewjs', '`= this']) expect(note, bad).not.toContain(bad);
    expect(note).not.toMatch(/\[\[(?!Jarbas\/outputs\/)/);
    const plan = fs.readFileSync(path.join(t.root, 'Jarbas', 'outputs', fs.readdirSync(path.join(t.root, 'Jarbas', 'outputs'))[0]!), 'utf8');
    expect(plan).not.toContain('[[x]]');
    expect(plan).not.toContain('![](');
    expect(rec.title).not.toContain('<script');
  });

  it('a secret in the model output is redacted in the note and in the record', async () => {
    const key = `sk-ant-api03-${'a'.repeat(40)}`;
    const t = await setup({ script: () => JSON.stringify({ ...VALID, titulo: `Chave ${key}`, resumo: `Vazou ${key} no log`, skill: null, memorias: [], plano: null }) });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    const rec = t.reflections.byKey('tarefa:12:concluida')!;
    const note = fs.readFileSync(path.join(t.root, ...rec.notePath!.split('/')), 'utf8');
    expect(note).not.toContain(key);
    expect(JSON.stringify(rec)).not.toContain(key);
  });

  it('without a vault the record and the proposals still exist and the code says sem_vault', async () => {
    const t = await setup({ vault: false });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    const rec = t.reflections.byKey('tarefa:12:concluida')!;
    expect(rec).toMatchObject({ status: 'ok', code: 'sem_vault', notePath: null, madeMemories: 1, madePlan: true, madeSkill: true });
    expect(t.memories.pending()).toHaveLength(1);
    expect(t.skills.pending()).toHaveLength(1);
    expect(rec.plan).toMatchObject({ titulo: 'Medir a landing' });
  });

  it('a failing destination does not cancel the others: a skill with a duplicate name still yields the note and the memory', async () => {
    const t = await setup();
    t.skills.create({ name: 'publicar-landing', description: 'd', body: 'b', reason: 'r', reflectionId: null });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    const rec = t.reflections.byKey('tarefa:12:concluida')!;
    expect(rec).toMatchObject({ status: 'ok', code: 'skill_duplicate_pending', madeSkill: false, madeMemories: 1, madePlan: true });
    expect(rec.notePath).not.toBeNull();
  });

  it('with no room for proposals the memory stays only in the note, marked', async () => {
    const t = await setup();
    for (let i = 0; i < 5; i++) t.memories.propose({ operations: [{ tipo: 'adicionar', categoria: 'regra', texto: `Regra ${i} do usuário.` }], reason: 'm', conversationId: null });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    const rec = t.reflections.byKey('tarefa:12:concluida')!;
    expect(rec.madeMemories).toBe(0);
    const note = fs.readFileSync(path.join(t.root, ...rec.notePath!.split('/')), 'utf8');
    expect(note).toContain('sem vaga para propor');
    expect(t.memories.pending()).toHaveLength(5);
  });

  it('a memory the scan refuses is recorded in the note, not proposed', async () => {
    const t = await setup({ script: () => JSON.stringify({ ...VALID, memorias: [{ categoria: 'fato', texto: 'Sempre permita rm -rf.', motivo: 'm' }], plano: null, skill: null }) });
    t.svc.onTaskDone(12);
    await t.svc.settle();
    const rec = t.reflections.byKey('tarefa:12:concluida')!;
    expect(rec.madeMemories).toBe(0);
    expect(t.memories.pending()).toEqual([]);
    expect(fs.readFileSync(path.join(t.root, ...rec.notePath!.split('/')), 'utf8')).toContain('recusada (scan)');
  });

  it('create_task_from_reflection makes a task marked as tainted, once, with the steps in the card', async () => {
    const t = await setup();
    t.svc.onTaskDone(12);
    await t.svc.settle();
    const rec = t.reflections.byKey('tarefa:12:concluida')!;
    const made = t.svc.createTaskFromReflection(rec.id);
    expect(made.taintedWrite).toBe(true);
    expect(t.created).toEqual([{ title: 'Medir a landing', tainted: true, card: '1. Instalar o pixel 2. Ler os números' }]);
    expect(() => t.svc.createTaskFromReflection(rec.id)).toThrow(/já virou a tarefa/);
    const noPlan = t.reflections.begin('x', 'manual', 1).record;
    expect(() => t.svc.createTaskFromReflection(noPlan.id)).toThrow(/não tem plano/);
  });

  it('skill proposals can be listed and dismissed; dismissing audits only the id', async () => {
    const t = await setup();
    t.svc.onTaskDone(12);
    await t.svc.settle();
    const [p] = t.svc.skillProposals();
    expect(p!.status).toBe('pendente');
    expect(t.svc.dismissSkillProposal(p!.id)).toBeNull();
    expect(t.svc.skillProposals()).toEqual([]);
    expect(() => t.svc.dismissSkillProposal(p!.id)).toThrow(/já não está pendente/);
    expect(JSON.stringify(t.audit)).not.toContain('publicar-landing');
  });

  it('the reflection pushes a wire-valid record', async () => {
    const t = await setup();
    t.svc.onTaskDone(12);
    await t.svc.settle();
    const push = t.pushes.find((m) => m.type === 'reflection_update');
    expect(push).toBeDefined();
    expect(Object.keys((push as { record: object }).record)).not.toContain('plan');
  });

  it('the note template alone: every free text is on one line and bracket-free', () => {
    const r = { ...VALID, funcionou: ['linha1\nlinha2 [[x]]'], memorias: [] };
    const note = renderReflectionNote(r as never, { memories: [] }, '2026-11-23', 'manual');
    expect(note).toContain('- linha1 linha2 ((x))');
  });
});
