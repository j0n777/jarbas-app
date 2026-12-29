import { ConversationRepo, ProjectsRepo, SessionRepo, Store, TaskRepo } from '@jarbas/core';
import { type ServerMessage, type SessionInfo, TASK_MAX_ACTIVE } from '@jarbas/protocol';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskService, type TaskSessionPort } from '../src/task-service';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

class FakeSessions implements TaskSessionPort {
  readonly byId = new Map<string, SessionInfo>();
  readonly asks = new Set<string>();
  readonly listeners = new Set<(s: SessionInfo) => void>();
  get(id: string) {
    return this.byId.get(id);
  }
  hasOpenAsks(id: string) {
    return this.asks.has(id);
  }
  /** id → time of its last event (tests set it) */
  activity = new Map<string, number>();
  lastActivityAt(id: string) {
    return this.activity.get(id);
  }
  onSessionUpdate(l: (s: SessionInfo) => void) {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }
  emit(s: SessionInfo) {
    this.byId.set(s.id, s);
    for (const l of this.listeners) l(s);
  }
}

function setup() {
  let clock = 1_000_000;
  const store = Store.open(':memory:');
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-tasksvc-'));
  dirs.push(projectDir);
  const projects = new ProjectsRepo(store);
  const project = projects.add(projectDir, 'jarbas', 1);
  const tasks = new TaskRepo(store, { branchOf: (cwd) => (cwd ? 'main' : null), now: () => clock });
  const conversations = new ConversationRepo(store, { newId: () => 'c1', now: () => clock });
  const repoSessions = new SessionRepo(store);
  const sessions = new FakeSessions();
  const addSession = (id: string, over: Partial<SessionInfo> = {}) => {
    const s: SessionInfo = {
      id, nodeId: 'local', kind: 'pty', preset: 'shell', projectRoot: projectDir, title: `janela ${id}`, role: 'worker', status: 'running',
      createdAt: 1, updatedAt: 1, ...over,
    };
    repoSessions.insert(s);
    sessions.byId.set(id, s);
    return s;
  };
  const requests = new Set<string>();
  const pushes: ServerMessage[] = [];
  const audits: [string, string, Record<string, unknown>][] = [];
  const svc = new TaskService({
    tasks,
    projects,
    conversations,
    sessions,
    requestSessions: () => requests,
    broadcast: (m) => pushes.push(m),
    audit: (actor, action, detail) => audits.push([actor, action, detail]),
    log: () => {},
    now: () => clock,
  });
  svc.start();
  const advance = (ms: number) => void (clock += ms);
  return { svc, store, tasks, conversations, sessions, addSession, requests, pushes, audits, project, advance };
}
const upserts = (pushes: ServerMessage[]) => pushes.flatMap((m) => (m.type === 'task_update' && m.change.kind === 'upsert' ? [m.change.task.id] : []));

describe('TaskService.create with notes (Plan 3S-2)', () => {
  it('writes the task and its notes in one transaction: a write failing at the second note leaves no task, no note, no push, no audit', () => {
    const { svc, store, tasks, pushes, audits } = setup();
    // an I/O failure on one note row (after the task row and the first note were written)
    store.db.exec("CREATE TEMP TRIGGER fail_note BEFORE INSERT ON task_notes WHEN NEW.text = 'falha' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;");
    expect(() => svc.create('user', { title: 'Do resumo', notes: ['Objetivo: login', 'falha', 'Próximos passos'] })).toThrow('disk I/O error');
    expect(tasks.list({ includeArchived: true })).toEqual([]);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM task_notes').get()).toEqual({ n: 0 });
    expect(pushes).toEqual([]);
    expect(audits).toEqual([]);
    // the notes in order after the system note, all by the author
    const t = svc.create('user', { title: 'Do resumo', notes: ['Objetivo: login', 'Próximos passos'] });
    expect(tasks.notes(t.id, 10).map((n) => [n.author, n.text])).toEqual([['sistema', 'tarefa criada pelo usuário'], ['user', 'Objetivo: login'], ['user', 'Próximos passos']]);
    expect(audits).toEqual([['user', 'task_created', { taskId: t.id, project: false, notes: 2 }]]);
  });
});

describe('TaskService — user and brain actions', () => {
  it('creates in a registered project (canonical root → place with the real root), pushes and audits ids only', () => {
    const { svc, pushes, audits, project } = setup();
    const t = svc.create('user', { title: 'Corrigir login secreto', projectRoot: project.root });
    expect(t).toMatchObject({ projectRoot: project.root, cwd: project.realRoot, branch: 'main' });
    expect(upserts(pushes)).toEqual([t.id]);
    expect(audits).toEqual([['user', 'task_created', { taskId: t.id, project: true, notes: 0 }]]);
    expect(JSON.stringify(audits)).not.toContain('secreto');
    expect(() => svc.create('user', { title: 'x', projectRoot: path.resolve('/nao-registrado') })).toThrow('projeto não registrado');
  });

  it('update audits field names (never values); delete pushes "deleted"; link pushes both tasks when a session moves', () => {
    const { svc, pushes, audits, addSession } = setup();
    addSession('s1');
    const a = svc.create('user', { title: 'a' });
    const b = svc.create('user', { title: 'b' });
    svc.update('jarbas', a.id, { summary: 'resumo secreto', status: 'em_andamento' });
    expect(audits.at(-1)).toEqual(['brain', 'task_updated', { taskId: a.id, fields: ['status', 'summary'], status: 'em_andamento' }]);
    svc.link('user', a.id, 's1');
    pushes.length = 0;
    svc.link('jarbas', b.id, 's1');
    expect(upserts(pushes).sort()).toEqual([a.id, b.id].sort());
    expect(svc.delete(b.id)).toEqual({ notes: 2, sessions: 1 });
    expect(pushes.at(-1)).toEqual({ type: 'task_update', change: { kind: 'deleted', id: b.id } });
    expect(JSON.stringify(audits)).not.toContain('secreto');
  });

  it('"aguardando você" is derived from the linked sessions: waiting_user/open ask, or a pending brain request', () => {
    const { svc, addSession, sessions, requests } = setup();
    addSession('s1');
    const t = svc.link('user', svc.create('user', { title: 'a' }).id, 's1');
    expect(svc.waiting(t)).toBe(false);
    sessions.asks.add('s1');
    expect(svc.waiting(t)).toBe(true);
    sessions.asks.clear();
    requests.add('s1');
    expect(svc.waiting(t)).toBe(true);
    requests.clear();
    sessions.byId.set('s1', { ...sessions.byId.get('s1')!, status: 'waiting_user' });
    expect(svc.waiting(t)).toBe(true);
  });

  it('a linked session that ends gets one system note and one push; other updates only move the activity', () => {
    const { svc, addSession, sessions, pushes, tasks } = setup();
    const s = addSession('s1-abcdefgh');
    const t = svc.link('user', svc.create('user', { title: 'a' }).id, 's1-abcdefgh');
    pushes.length = 0;
    sessions.emit({ ...s, status: 'waiting_user' });
    expect(pushes).toEqual([]);
    sessions.emit({ ...s, status: 'stopped' });
    sessions.emit({ ...s, status: 'stopped' });
    expect(upserts(pushes)).toEqual([t.id]);
    expect(tasks.notes(t.id, 20).filter((n) => n.text.includes('terminou'))).toHaveLength(1);
    svc.stop();
    sessions.emit({ ...s, status: 'error' });
    expect(upserts(pushes)).toEqual([t.id]);
  });

  it('an activity bump (session update, focused message) pushes the task, at most once per task every 5 s', () => {
    const { svc, addSession, sessions, pushes, advance } = setup();
    const s = addSession('s1');
    const a = svc.link('user', svc.create('user', { title: 'a' }).id, 's1');
    const b = svc.create('user', { title: 'b' });
    pushes.length = 0;
    // within 5 s of the task's last push: nothing
    sessions.emit({ ...s, status: 'waiting_user' });
    svc.activity(b.id);
    expect(pushes).toEqual([]);
    advance(5_000);
    sessions.emit({ ...s, status: 'running' });
    svc.activity(b.id);
    expect(upserts(pushes)).toEqual([a.id, b.id]);
    const pushed = pushes.flatMap((m) => (m.type === 'task_update' && m.change.kind === 'upsert' ? [m.change.task] : []));
    expect(pushed[0]!.lastActivityAt).toBe(a.lastActivityAt + 5_000);
    advance(4_999);
    sessions.emit({ ...s, status: 'waiting_user' });
    svc.activity(b.id);
    expect(upserts(pushes)).toEqual([a.id, b.id]);
    advance(1);
    sessions.emit({ ...s, status: 'running' });
    expect(upserts(pushes)).toEqual([a.id, b.id, a.id]);
    // an unknown or deleted task pushes nothing
    svc.delete(b.id);
    advance(5_000);
    svc.activity(b.id);
    svc.activity(999);
    expect(upserts(pushes)).toEqual([a.id, b.id, a.id]);
  });
});

const CLEAN = { tainted: false };

describe('TaskService — the brain port', () => {
  it('create: the daemon refusal comes back as a reason and its code, not audited here (the MCP route audits it once)', () => {
    const { svc, audits } = setup();
    const port = svc.port();
    for (let i = 0; i < TASK_MAX_ACTIVE; i++) expect(port.create({ titulo: `t${i}` }, CLEAN).ok).toBe(true);
    const r = port.create({ titulo: 'título secreto' }, CLEAN);
    expect(r).toEqual({ ok: false, reason: 'limite de 50 tarefas ativas atingido — conclua, cancele ou arquive uma antes', code: 'too_many_active' });
    expect(audits.filter((a) => a[1] === 'task_refused')).toEqual([]);
    expect(JSON.stringify(audits)).not.toContain('secreto');
  });

  it('update maps resumo/cartao/nota; get returns notes and sessions and is audited; list filters', () => {
    const { svc, addSession, audits, project } = setup();
    addSession('s1');
    const port = svc.port();
    const id = (port.create({ titulo: 'Migração', projectRoot: project.root, objetivo: 'mover o banco' }, CLEAN) as { id: number }).id;
    port.create({ titulo: 'Outra' }, CLEAN);
    expect(port.update(id, { status: 'em_andamento', resumo: 'metade', cartao: { progresso: '50%' }, nota: 'avião atrasou' }, CLEAN)).toEqual({ ok: true });
    expect(port.link(id, 's1', CLEAN)).toEqual({ ok: true });
    const d = port.get(id)!;
    expect(d).toMatchObject({ projectName: 'jarbas', waiting: false, task: { summary: 'metade', card: { objetivo: 'mover o banco', progresso: '50%' } } });
    expect(d.sessions).toEqual([{ id: 's1', title: 'janela s1', preset: 'shell', status: 'running' }]);
    expect(d.notes.map((n) => n.text)).toContain('avião atrasou');
    expect(audits).toContainEqual(['brain', 'brain_read_task', { taskId: id }]);
    expect(port.get(999)).toBeUndefined();
    expect(port.list({ status: 'em_andamento' }).map((t) => t.task.id)).toEqual([id]);
    expect(port.list({ projectRoot: project.root }).map((t) => t.task.id)).toEqual([id]);
    expect(port.list({ consulta: 'aviao' }).map((t) => t.task.id)).toEqual([id]);
  });

  it('link and update refusals carry their codes (too_many_sessions and the others map to fixed reasons in the brain)', () => {
    const { svc, addSession } = setup();
    addSession('b1', { role: 'brain' });
    const port = svc.port();
    const id = svc.create('user', { title: 'a' }).id;
    expect(port.link(id, 'b1', CLEAN)).toMatchObject({ ok: false, code: 'brain_session' });
    expect(port.link(id, 'nope', CLEAN)).toMatchObject({ ok: false, code: 'unknown_session' });
    expect(port.update(999, { nota: 'x' }, CLEAN)).toMatchObject({ ok: false, code: 'unknown_task' });
    expect(port.update(id, {}, CLEAN)).toMatchObject({ ok: false, code: 'nothing_to_change' });
  });

  it('focus: refused without an open conversation, for a missing or an archived task; sets the conversation focus', () => {
    const { svc, conversations, audits } = setup();
    const port = svc.port();
    const a = svc.create('user', { title: 'a' });
    expect(port.focus(a.id)).toEqual({ ok: false, reason: 'nenhuma conversa aberta', code: 'no_conversation' });
    const c = conversations.ensureOpen();
    expect(port.focus(a.id)).toEqual({ ok: true });
    expect(conversations.focus(c.id)).toBe(a.id);
    expect(audits).toContainEqual(['brain', 'task_focused', { taskId: a.id }]);
    expect(port.focus(999)).toMatchObject({ ok: false, code: 'unknown_task' });
    svc.archive(a.id, true);
    expect(port.focus(a.id)).toMatchObject({ ok: false, code: 'unknown_task' });
    // archiving cleared the focus (security review, Task 16): messages are never recorded with an archived task
    expect(conversations.focus(c.id)).toBeUndefined();
    svc.archive(a.id, false);
    expect(port.focus(a.id)).toEqual({ ok: true });
    expect(port.focus(null)).toEqual({ ok: true });
    expect(conversations.focus(c.id)).toBeUndefined();
  });

  it('auto archive: a linked session that worked in the last 14 days keeps the task alive; an idle one does not', () => {
    const { svc, sessions, addSession, advance } = setup();
    const a = svc.create('user', { title: 'a' });
    svc.update('user', a.id, { status: 'em_andamento' });
    const s = addSession('s1');
    svc.link('user', a.id, s.id);
    advance(15 * 86_400_000);
    // the task's own record is 15 days old, but the session printed output 3 days ago
    sessions.activity.set('s1', 1_000_000 + 12 * 86_400_000);
    expect(() => svc.archive(a.id, true, true)).toThrow('parada há tempo suficiente');
    // 20 days of silence from the session too: archived
    sessions.activity.set('s1', 1_000_000 - 5 * 86_400_000);
    expect(svc.archive(a.id, true, true).archivedAt).not.toBeNull();
  });

  it('auto archive: only an em_andamento task idle for 14 days; audited as the system; unarchiving counts as activity', () => {
    const { svc, tasks, audits, advance } = setup();
    const a = svc.create('user', { title: 'a' });
    svc.update('user', a.id, { status: 'em_andamento' });
    const b = svc.create('user', { title: 'b' }); // a_fazer
    advance(13 * 86_400_000);
    expect(() => svc.archive(a.id, true, true)).toThrow('parada há tempo suficiente');
    advance(2 * 86_400_000);
    expect(() => svc.archive(b.id, true, true)).toThrow('parada há tempo suficiente');
    expect(() => svc.archive(a.id, false, true)).toThrow('parada há tempo suficiente');
    expect(svc.archive(a.id, true, true).archivedAt).not.toBeNull();
    expect(audits).toContainEqual(['system', 'task_archived', { taskId: a.id, archived: true, auto: true }]);
    expect(tasks.notes(a.id, 20).map((n) => n.text)).toContain('tarefa arquivada sozinha (parada há muito tempo)');
    // "Desfazer": back, and not stale any more (it would be archived again at once otherwise)
    const back = svc.archive(a.id, false);
    expect(back.archivedAt).toBeNull();
    expect(() => svc.archive(a.id, true, true)).toThrow('parada há tempo suficiente');
  });

  it('openForPack: open tasks as the brain sees them (waiting, project name), at most 8', () => {
    const { svc, project } = setup();
    for (let i = 0; i < 10; i++) svc.create('user', { title: `t${i}`, ...(i === 9 ? { projectRoot: project.root } : {}) });
    const pack = svc.openForPack();
    expect(pack).toHaveLength(8);
    expect(pack.find((t) => t.task.title === 't9')).toMatchObject({ projectName: 'jarbas', waiting: false });
    expect(svc.taskOpen(1)).toBe(true);
    expect(svc.taskOpen(99)).toBe(false);
  });
});

describe('TaskService — tainted brain writes (security review)', () => {
  it('a tainted create/update/link flags the task and audits the flag only; a clean one does not', () => {
    const { svc, addSession, audits } = setup();
    addSession('s1');
    const port = svc.port();
    const clean = (port.create({ titulo: 'limpa' }, CLEAN) as { id: number }).id;
    port.update(clean, { resumo: 'ok' }, CLEAN);
    expect(svc.get(clean).task.taintedWrite).toBeUndefined();
    const dirty = (port.create({ titulo: 'segredo-titulo' }, { tainted: true }) as { id: number }).id;
    expect(svc.get(dirty).task.taintedWrite).toBe(true);
    const other = svc.create('user', { title: 'b' }).id;
    port.update(other, { nota: 'segredo-nota' }, { tainted: true });
    const linked = svc.create('user', { title: 'c' }).id;
    port.link(linked, 's1', { tainted: true });
    expect(svc.list().filter((t) => t.taintedWrite).map((t) => t.id).sort()).toEqual([dirty, other, linked].sort());
    expect(audits).toContainEqual(['brain', 'task_created', { taskId: dirty, project: false, notes: 0, taintedWrite: true }]);
    expect(audits).toContainEqual(['brain', 'task_updated', { taskId: other, fields: ['note'], taintedWrite: true }]);
    expect(audits).toContainEqual(['brain', 'task_session_linked', { taskId: linked, sessionId: 's1', taintedWrite: true }]);
    expect(audits).toContainEqual(['brain', 'task_created', { taskId: clean, project: false, notes: 0 }]);
    expect(JSON.stringify(audits)).not.toContain('segredo');
  });
});

describe('TaskService — bounds (checklist item 17)', () => {
  it('listar_tarefas returns at most 50 tasks; the pack at most 8', () => {
    const { svc } = setup();
    for (let i = 0; i < TASK_MAX_ACTIVE; i++) svc.create('user', { title: `t${i}` });
    for (let i = 1; i <= 5; i++) svc.update('user', i, { status: 'concluida' });
    for (let i = 0; i < 5; i++) svc.create('user', { title: `mais${i}` });
    expect(svc.list()).toHaveLength(55);
    expect(svc.port().list({})).toHaveLength(50);
    expect(svc.openForPack()).toHaveLength(8);
  });
});

describe('TaskService.onTaskDone (Front 3: the reflection trigger)', () => {
  function withHook(hook: (id: number) => void) {
    const store = Store.open(':memory:');
    const tasks = new TaskRepo(store, { branchOf: () => null });
    const svc = new TaskService({
      tasks,
      projects: new ProjectsRepo(store),
      conversations: new ConversationRepo(store),
      sessions: new FakeSessions(),
      requestSessions: () => new Set(),
      broadcast: () => {},
      audit: () => {},
      log: () => {},
      onTaskDone: hook,
    });
    return svc;
  }

  it('fires once per transition to concluida, by the user or the brain; not for other statuses nor the same status again', () => {
    const done: number[] = [];
    const svc = withHook((id) => done.push(id));
    const t = svc.create('user', { title: 'Uma tarefa' });
    svc.update('user', t.id, { status: 'em_andamento' });
    expect(done).toEqual([]);
    svc.update('jarbas', t.id, { status: 'concluida' });
    expect(done).toEqual([t.id]);
    expect(() => svc.update('user', t.id, { status: 'concluida' })).toThrow();
    expect(done).toEqual([t.id]);
    svc.update('user', t.id, { status: 'em_andamento' });
    svc.update('user', t.id, { status: 'concluida' });
    expect(done).toEqual([t.id, t.id]);
    const u = svc.create('user', { title: 'Outra' });
    svc.update('user', u.id, { status: 'cancelada' });
    expect(done).toEqual([t.id, t.id]);
  });

  it('a throwing hook never breaks the update; without a hook nothing happens', () => {
    const svc = withHook(() => {
      throw new Error('boom');
    });
    const t = svc.create('user', { title: 'Tarefa' });
    expect(svc.update('user', t.id, { status: 'concluida' }).status).toBe('concluida');
    const { svc: plain } = setup();
    const p = plain.create('user', { title: 'Sem gancho' });
    expect(plain.update('user', p.id, { status: 'concluida' }).status).toBe('concluida');
  });
});
