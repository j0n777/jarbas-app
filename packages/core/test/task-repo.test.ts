import { type SessionInfo, TASK_MAX_ACTIVE, TASK_MAX_NOTES } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { ConversationRepo, SessionRepo, Store, TaskError, type TaskPlace, TaskRepo, transitionDates } from '../src/index';

function setup(opts: { branch?: string | null; projectOf?: (root: string) => TaskPlace | undefined } = {}) {
  let t = 1000;
  const store = Store.open(':memory:');
  const branches: (string | null)[] = [];
  const repo = new TaskRepo(store, {
    now: () => t,
    branchOf: (cwd) => {
      branches.push(cwd);
      return cwd === null ? null : (opts.branch ?? 'main');
    },
    ...(opts.projectOf ? { projectOf: opts.projectOf } : {}),
  });
  const sessions = new SessionRepo(store);
  const session = (id: string, over: Partial<SessionInfo> = {}) =>
    sessions.insert({
      id, nodeId: 'local', kind: 'pty', preset: 'shell', projectRoot: '/proj', title: `T ${id}`, role: 'worker',
      status: 'running', createdAt: 1, updatedAt: 1, ...over,
    });
  return { store, repo, session, branches, clock: { set: (ms: number) => void (t = ms) } };
}
const place: TaskPlace = { root: '/proj', cwd: '/proj' };
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err instanceof TaskError ? err.code : 'other';
  }
};

describe('TaskRepo — create and read', () => {
  it('creates a task (a_fazer) with its place, branch, objective and a system note', () => {
    const { repo } = setup();
    const t = repo.create({ title: ' Corrigir   login ', place, objetivo: 'login volta a funcionar' }, 'jarbas');
    expect(t).toMatchObject({
      id: 1, title: 'Corrigir login', projectRoot: '/proj', cwd: '/proj', branch: 'main', status: 'a_fazer', summary: '',
      card: { objetivo: 'login volta a funcionar', decisoes: '', progresso: '', proximos_passos: '' },
      createdAt: 1000, updatedAt: 1000, startedAt: null, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: 1000, sessionIds: [],
    });
    expect(repo.notes(1, 20).map((n) => [n.author, n.text])).toEqual([['sistema', 'tarefa criada pelo Jarbas']]);
  });

  it('without a project: no folder and no branch', () => {
    const { repo } = setup();
    expect(repo.create({ title: 'x' }, 'user')).toMatchObject({ projectRoot: null, cwd: null, branch: null, card: null });
  });

  it('refuses an empty or too long title, and a 51st active task (PT-BR reasons, no task text)', () => {
    const { repo } = setup();
    expect(code(() => repo.create({ title: '  ' }, 'user'))).toBe('invalid_text');
    expect(code(() => repo.create({ title: 'x'.repeat(121) }, 'user'))).toBe('invalid_text');
    for (let i = 0; i < TASK_MAX_ACTIVE; i++) repo.create({ title: `t${i}` }, 'user');
    try {
      repo.create({ title: 'segredo do título' }, 'user');
      expect.unreachable();
    } catch (err) {
      expect((err as TaskError).code).toBe('too_many_active');
      expect((err as Error).message).not.toContain('segredo');
    }
  });

  it('lists the most recent activity first; archived only on request', () => {
    const { repo, clock } = setup();
    repo.create({ title: 'a' }, 'user');
    clock.set(2000);
    repo.create({ title: 'b' }, 'user');
    expect(repo.list().map((t) => t.title)).toEqual(['b', 'a']);
    repo.setArchived(2, true);
    expect(repo.list().map((t) => t.title)).toEqual(['a']);
    expect(repo.list({ includeArchived: true }).map((t) => t.title)).toEqual(['b', 'a']);
  });
});

describe('TaskRepo — status transitions', () => {
  it('stamps started_at once, done_at/cancelled_at on entry, and reopening clears them', () => {
    expect(transitionDates({ startedAt: null }, 'em_andamento', 5)).toEqual({ startedAt: 5, doneAt: null, cancelledAt: null });
    expect(transitionDates({ startedAt: 2 }, 'em_andamento', 5)).toEqual({ startedAt: 2, doneAt: null, cancelledAt: null });
    expect(transitionDates({ startedAt: 2 }, 'concluida', 9)).toEqual({ startedAt: 2, doneAt: 9, cancelledAt: null });
    expect(transitionDates({ startedAt: 2 }, 'cancelada', 9)).toEqual({ startedAt: 2, doneAt: null, cancelledAt: 9 });
    expect(transitionDates({ startedAt: 2 }, 'a_fazer', 9)).toEqual({ startedAt: 2, doneAt: null, cancelledAt: null });
  });

  it('update: status with a system note, branch re-read; summary, card and note; activity moves', () => {
    const { repo, clock, branches } = setup();
    repo.create({ title: 'x', place }, 'user');
    branches.length = 0;
    clock.set(5000);
    const t = repo.update(1, { status: 'em_andamento', summary: 'falta o teste', card: { progresso: 'reproduzido' }, note: 'achei a causa' }, 'jarbas');
    expect(t).toMatchObject({ status: 'em_andamento', startedAt: 5000, summary: 'falta o teste', updatedAt: 5000, lastActivityAt: 5000 });
    expect(t.card).toMatchObject({ progresso: 'reproduzido' });
    expect(branches).toEqual(['/proj']);
    expect(repo.notes(1, 20).map((n) => [n.author, n.text])).toEqual([
      ['sistema', 'tarefa criada pelo usuário'],
      ['sistema', 'status: a fazer → em andamento (pelo Jarbas)'],
      ['jarbas', 'achei a causa'],
    ]);
    clock.set(6000);
    expect(repo.update(1, { status: 'concluida' }, 'user')).toMatchObject({ doneAt: 6000 });
    expect(repo.update(1, { status: 'em_espera' }, 'user')).toMatchObject({ doneAt: null, cancelledAt: null, startedAt: 5000 });
  });

  it('refuses an empty change, an archived task, an unknown task and a card past 1 200 (nothing written)', () => {
    const { repo } = setup();
    repo.create({ title: 'x' }, 'user');
    expect(code(() => repo.update(1, {}, 'user'))).toBe('nothing_to_change');
    expect(code(() => repo.update(9, { summary: 'a' }, 'user'))).toBe('unknown_task');
    expect(code(() => repo.update(1, { card: { objetivo: 'a'.repeat(400), decisoes: 'b'.repeat(400), progresso: 'c'.repeat(400), proximos_passos: 'd' }, note: 'n' }, 'jarbas'))).toBe(
      'invalid_text',
    );
    expect(repo.get(1)!.card).toBeNull();
    expect(repo.notes(1, 20)).toHaveLength(1);
    repo.setArchived(1, true);
    expect(code(() => repo.update(1, { summary: 'a' }, 'user'))).toBe('archived');
  });

  it('reopening into the active set respects the 50-active limit', () => {
    const { repo } = setup();
    repo.create({ title: 'feita' }, 'user');
    repo.update(1, { status: 'concluida' }, 'user');
    for (let i = 0; i < TASK_MAX_ACTIVE; i++) repo.create({ title: `t${i}` }, 'user');
    expect(code(() => repo.update(1, { status: 'a_fazer' }, 'user'))).toBe('too_many_active');
    expect(repo.update(1, { status: 'cancelada' }, 'user').status).toBe('cancelada');
  });
});

describe('TaskRepo — sessions', () => {
  it('links a session (system note, activity, branch); a session moves to its new task', () => {
    const { repo, session, clock } = setup();
    session('s1-abcdefgh');
    repo.create({ title: 'a', place }, 'user');
    repo.create({ title: 'b', place }, 'user');
    clock.set(3000);
    expect(repo.link(1, 's1-abcdefgh', 'jarbas').sessionIds).toEqual(['s1-abcdefgh']);
    expect(repo.taskOfSession('s1-abcdefgh')).toBe(1);
    expect(repo.link(1, 's1-abcdefgh', 'jarbas').sessionIds).toEqual(['s1-abcdefgh']); // idempotent, no new note
    repo.link(2, 's1-abcdefgh', 'user');
    expect(repo.get(1)!.sessionIds).toEqual([]);
    expect(repo.get(2)!.sessionIds).toEqual(['s1-abcdefgh']);
    expect(repo.notes(1, 20).map((n) => n.text)).toEqual(['tarefa criada pelo usuário', 'sessão s1-abcde ligada (pelo Jarbas)', 'sessão s1-abcde movida para a tarefa T2']);
    expect(repo.get(2)!.lastActivityAt).toBe(3000);
  });

  it('refuses unknown sessions, the brain session, archived tasks; unlink only from the task it is in', () => {
    const { repo, session } = setup();
    session('brain', { role: 'brain' });
    session('s1');
    repo.create({ title: 'a' }, 'user');
    repo.create({ title: 'b' }, 'user');
    expect(code(() => repo.link(1, 'nope', 'user'))).toBe('unknown_session');
    expect(code(() => repo.link(1, 'brain', 'user'))).toBe('brain_session');
    repo.link(1, 's1', 'user');
    expect(code(() => repo.unlink(2, 's1', 'user'))).toBe('not_linked');
    expect(repo.unlink(1, 's1', 'user').sessionIds).toEqual([]);
    repo.setArchived(2, true);
    expect(code(() => repo.link(2, 's1', 'user'))).toBe('archived');
  });

  it('a task without a project adopts the registered project of the first linked session', () => {
    const { repo, session } = setup({ projectOf: (root) => (root === '/proj' ? { root: '/proj-key', cwd: '/proj' } : undefined) });
    session('s1');
    repo.create({ title: 'a' }, 'user');
    expect(repo.link(1, 's1', 'user')).toMatchObject({ projectRoot: '/proj-key', cwd: '/proj', branch: 'main' });
  });

  it('notes a linked session that ended exactly once, even across a restart', () => {
    const { repo, session, store } = setup();
    session('s1-abcdefgh');
    repo.create({ title: 'a' }, 'user');
    repo.link(1, 's1-abcdefgh', 'user');
    expect(repo.noteSessionEnded('s1-abcdefgh', 'stopped')?.id).toBe(1);
    expect(repo.noteSessionEnded('s1-abcdefgh', 'stopped')).toBeUndefined();
    expect(new TaskRepo(store).noteSessionEnded('s1-abcdefgh', 'stopped')).toBeUndefined();
    expect(repo.noteSessionEnded('nao-ligada', 'done')).toBeUndefined();
    expect(repo.notes(1, 20).filter((n) => n.text.includes('terminou')).map((n) => n.text)).toEqual(['sessão s1-abcde terminou (parada)']);
  });

  it('touchSession moves the activity of the linked task only (and says which)', () => {
    const { repo, session, clock } = setup();
    session('s1');
    repo.create({ title: 'a' }, 'user');
    repo.link(1, 's1', 'user');
    clock.set(9000);
    expect(repo.touchSession('s1')).toBe(1);
    expect(repo.touchSession('outra')).toBeUndefined();
    expect(repo.get(1)!.lastActivityAt).toBe(9000);
  });
});

describe('TaskRepo — notes, search, archive and delete', () => {
  it('keeps at most 200 notes per task: the oldest system notes go first', () => {
    const { repo } = setup();
    repo.create({ title: 'a' }, 'user'); // 1 system note
    for (let i = 0; i < TASK_MAX_NOTES; i++) repo.update(1, { note: `nota ${i}` }, 'jarbas');
    const all = repo.notes(1, TASK_MAX_NOTES + 10);
    expect(all).toHaveLength(TASK_MAX_NOTES);
    expect(all.some((n) => n.author === 'sistema')).toBe(false);
    expect(all[0]!.text).toBe('nota 0');
    repo.update(1, { note: 'mais uma' }, 'user');
    const after = repo.notes(1, TASK_MAX_NOTES + 10);
    expect(after).toHaveLength(TASK_MAX_NOTES);
    expect(after[0]!.text).toBe('nota 1');
    expect(repo.notes(1, 3).map((n) => n.text)).toEqual(['nota 198', 'nota 199', 'mais uma']);
  });

  it('search matches notes (FTS, no accents) and title/summary (folded), literally', () => {
    const { repo } = setup();
    repo.create({ title: 'Migração do banco' }, 'user');
    repo.create({ title: 'outra' }, 'user');
    repo.update(2, { note: 'o avião atrasou' }, 'jarbas');
    expect(repo.search('migracao')).toEqual([1]);
    expect(repo.search('AVIAO')).toEqual([2]);
    expect(repo.search('"* NEAR(')).toEqual([]);
    expect(repo.search('   ')).toEqual([]);
  });

  it('archiving is reversible (with notes); unarchiving counts against the active limit', () => {
    const { repo } = setup();
    repo.create({ title: 'a' }, 'user');
    expect(repo.setArchived(1, true).archivedAt).toBe(1000);
    expect(repo.setArchived(1, true).archivedAt).toBe(1000);
    expect(repo.setArchived(1, false).archivedAt).toBeNull();
    expect(repo.notes(1, 20).map((n) => n.text).slice(1)).toEqual(['tarefa arquivada pelo usuário', 'tarefa desarquivada pelo usuário']);
  });

  it('delete removes the task, its notes and links; the focus and message pointers are cleared', () => {
    const { repo, session, store } = setup();
    session('s1');
    repo.create({ title: 'a' }, 'user');
    repo.link(1, 's1', 'user');
    repo.update(1, { note: 'segredo' }, 'jarbas');
    const conv = new ConversationRepo(store, { newId: () => 'c1' });
    const c = conv.ensureOpen();
    conv.setFocus(c.id, 1);
    const m = conv.addMessage(c.id, 'user', 'oi');
    expect(repo.delete(1)).toEqual({ notes: 3, sessions: 1 });
    expect(repo.get(1)).toBeUndefined();
    expect(repo.taskOfSession('s1')).toBeUndefined();
    expect(conv.focus(c.id)).toBeUndefined();
    expect(conv.messageTask(m.id)).toBeUndefined();
    expect(store.db.prepare("SELECT rowid FROM task_notes_fts WHERE task_notes_fts MATCH '\"segredo\"'").all()).toEqual([]);
    expect(code(() => repo.delete(1))).toBe('unknown_task');
  });

  it('openForPack: not archived, not closed, most recent first, at most `limit`', () => {
    const { repo, clock } = setup();
    for (let i = 1; i <= 10; i++) {
      clock.set(i * 1000);
      repo.create({ title: `t${i}` }, 'user');
    }
    repo.update(10, { status: 'concluida' }, 'user');
    repo.setArchived(9, true);
    expect(repo.openForPack(8).map((t) => t.id)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
  });
});

describe('TaskRepo — bounds', () => {
  it('link refuses the 201st session of a task (fixed PT-BR reason, no task text)', () => {
    const { repo, session } = setup();
    repo.create({ title: 'segredo do título' }, 'user');
    for (let i = 0; i < 200; i++) {
      session(`s${i}`);
      repo.link(1, `s${i}`, 'user');
    }
    session('s200');
    try {
      repo.link(1, 's200', 'user');
      expect.unreachable();
    } catch (err) {
      expect((err as TaskError).code).toBe('too_many_sessions');
      expect((err as Error).message).not.toContain('segredo');
    }
    expect(repo.get(1)!.sessionIds).toHaveLength(200);
    expect(repo.taskOfSession('s200')).toBeUndefined();
    expect(repo.link(1, 's0', 'user').sessionIds).toHaveLength(200); // already linked: still fine
  });

  it('list: every open task plus the 100 most recent closed ones; archived (100 most recent) only on request', () => {
    const { repo, clock } = setup();
    clock.set(1);
    repo.create({ title: 'aberta antiga' }, 'user');
    for (let i = 0; i < 105; i++) {
      clock.set(100 + i);
      const t = repo.create({ title: `fechada ${i}` }, 'user');
      repo.update(t.id, { status: i % 2 === 0 ? 'concluida' : 'cancelada' }, 'user');
    }
    clock.set(1000);
    repo.setArchived(2, true); // the oldest closed one
    const listed = repo.list();
    expect(listed).toHaveLength(101);
    expect(listed.at(-1)!.title).toBe('aberta antiga');
    expect(listed[0]!.title).toBe('fechada 104');
    expect(listed.some((t) => t.title === 'fechada 4')).toBe(false); // 6th oldest closed: past the 100
    expect(listed.some((t) => t.title === 'fechada 5')).toBe(true);
    expect(listed.some((t) => t.archivedAt !== null)).toBe(false);
    const all = repo.list({ includeArchived: true });
    expect(all).toHaveLength(102);
    expect(all.some((t) => t.id === 2)).toBe(true);
    expect(repo.search('fechada')).toHaveLength(105); // search still sees every task, archived ones too
  });

  it('listAllForExport: every task (open, every closed, every archived) with its links, most recent first, unbounded', () => {
    const { repo, clock, session } = setup();
    session('s1');
    clock.set(1);
    repo.create({ title: 'aberta' }, 'user');
    repo.link(1, 's1', 'user');
    for (let i = 0; i < 105; i++) {
      clock.set(100 + i);
      const t = repo.create({ title: `fechada ${i}` }, 'user');
      repo.update(t.id, { status: 'concluida' }, 'user');
    }
    for (let i = 0; i < 103; i++) {
      clock.set(1000 + i);
      const t = repo.create({ title: `arquivada ${i}` }, 'user');
      repo.update(t.id, { status: 'cancelada' }, 'user');
      repo.setArchived(t.id, true);
    }
    const all = repo.listAllForExport();
    expect(all).toHaveLength(1 + 105 + 103);
    expect(all.filter((t) => t.archivedAt !== null)).toHaveLength(103);
    expect(all[0]!.title).toBe('arquivada 102');
    expect(all.find((t) => t.id === 1)!.sessionIds).toEqual(['s1']);
    expect(repo.list({ includeArchived: true })).toHaveLength(1 + 100 + 100); // the UI list stays bounded
  });

  it('delete clears only the focus that pointed at the deleted task', () => {
    const { repo, store } = setup();
    repo.create({ title: 'a' }, 'user');
    repo.create({ title: 'b' }, 'user');
    let n = 0;
    const conv = new ConversationRepo(store, { newId: () => `c${++n}` });
    const c1 = conv.ensureOpen();
    conv.setFocus(c1.id, 1);
    store.db.prepare("INSERT INTO conversations (id, started_at, focus_task_id) VALUES ('other', 1, 2)").run();
    repo.delete(1);
    expect(conv.focus(c1.id)).toBeUndefined();
    expect(conv.focus('other')).toBe(2);
    expect(store.db.prepare('SELECT count(*) AS n FROM conversations WHERE focus_task_id = 1').get()).toEqual({ n: 0 });
  });
});

describe('TaskRepo — review fixes', () => {
  it('unarchiving an open task is refused when 50 are active (nothing changes)', () => {
    const { repo } = setup();
    repo.create({ title: 'arquivada' }, 'user');
    repo.setArchived(1, true);
    for (let i = 0; i < TASK_MAX_ACTIVE; i++) repo.create({ title: `t${i}` }, 'user');
    const before = repo.notes(1, 20).length;
    expect(code(() => repo.setArchived(1, false))).toBe('too_many_active');
    expect(repo.get(1)!.archivedAt).toBe(1000);
    expect(repo.notes(1, 20)).toHaveLength(before);
  });

  it('a new system note never evicts itself: the oldest other notes go', () => {
    const { repo } = setup();
    repo.create({ title: 'a' }, 'user');
    for (let i = 0; i < TASK_MAX_NOTES; i++) repo.update(1, { note: `nota ${i}` }, 'user');
    repo.update(1, { status: 'em_andamento' }, 'user');
    const all = repo.notes(1, TASK_MAX_NOTES + 10);
    expect(all).toHaveLength(TASK_MAX_NOTES);
    expect(all.at(-1)).toMatchObject({ author: 'sistema', text: 'status: a fazer → em andamento (pelo usuário)' });
    expect(all[0]!.text).toBe('nota 1');
  });

  it('a status equal to the current one is nothing to change on its own (activity untouched)', () => {
    const { repo, clock } = setup();
    repo.create({ title: 'a' }, 'user');
    clock.set(5000);
    expect(code(() => repo.update(1, { status: 'a_fazer' }, 'user'))).toBe('nothing_to_change');
    expect(repo.get(1)).toMatchObject({ updatedAt: 1000, lastActivityAt: 1000 });
    expect(repo.update(1, { status: 'a_fazer', summary: 's' }, 'user')).toMatchObject({ summary: 's', lastActivityAt: 5000 });
    expect(repo.notes(1, 20)).toHaveLength(1);
  });

  it('noteSessionEnded labels every final status in PT-BR', () => {
    const { repo, session } = setup();
    repo.create({ title: 'a' }, 'user');
    for (const s of ['s1', 's2', 's3']) {
      session(s);
      repo.link(1, s, 'user');
    }
    repo.noteSessionEnded('s1', 'done');
    repo.noteSessionEnded('s2', 'error');
    repo.noteSessionEnded('s3', 'stopped');
    // @ts-expect-error only final statuses are accepted
    repo.noteSessionEnded('s3', 'running');
    expect(repo.notes(1, 20).filter((n) => n.text.includes('terminou')).map((n) => n.text)).toEqual([
      'sessão s1 terminou (concluída)',
      'sessão s2 terminou (com erro)',
      'sessão s3 terminou (parada)',
    ]);
  });
});

describe('TaskRepo — security review (3M-2 Task 16)', () => {
  it('archiving clears the focus that pointed at the task (messages are never tagged with an archived task); unarchiving does not restore it', () => {
    const { repo, store } = setup();
    repo.create({ title: 'a' }, 'user');
    repo.create({ title: 'b' }, 'user');
    let n = 0;
    const conv = new ConversationRepo(store, { newId: () => `c${++n}` });
    const c1 = conv.ensureOpen();
    conv.setFocus(c1.id, 1);
    store.db.prepare("INSERT INTO conversations (id, started_at, focus_task_id) VALUES ('other', 1, 2)").run();
    repo.setArchived(1, true);
    expect(conv.focus(c1.id)).toBeUndefined();
    expect(conv.focus('other')).toBe(2);
    const m = conv.addMessage(c1.id, 'user', 'oi');
    expect(conv.messageTask(m.id)).toBeUndefined();
    repo.setArchived(1, false);
    expect(conv.focus(c1.id)).toBeUndefined();
  });
});

describe('TaskRepo — tainted writes (ASI06 provenance, security review)', () => {
  it('create, update and link with taintedWrite flag the task; it never clears (not by a clean write, not by the user)', () => {
    const { repo, session } = setup();
    session('s1');
    expect(repo.create({ title: 'limpa' }, 'jarbas').taintedWrite).toBeUndefined();
    expect(repo.update(1, { summary: 's' }, 'jarbas')).not.toHaveProperty('taintedWrite');
    expect(repo.create({ title: 'suja' }, 'jarbas', { taintedWrite: true }).taintedWrite).toBe(true);
    expect(repo.update(1, { note: 'n' }, 'jarbas', { taintedWrite: true }).taintedWrite).toBe(true);
    repo.create({ title: 'ligada' }, 'user');
    expect(repo.link(3, 's1', 'jarbas', { taintedWrite: true }).taintedWrite).toBe(true);
    expect(repo.update(1, { summary: 'limpo' }, 'jarbas').taintedWrite).toBe(true);
    expect(repo.update(1, { title: 'revisada', summary: '' }, 'user').taintedWrite).toBe(true);
    expect(repo.setArchived(1, true).taintedWrite).toBe(true);
    expect(repo.list({ includeArchived: true }).filter((t) => t.taintedWrite).map((t) => t.id).sort()).toEqual([1, 2, 3]);
  });

  it('a refused write leaves the flag untouched', () => {
    const { repo } = setup();
    repo.create({ title: 'a' }, 'user');
    expect(code(() => repo.update(1, { note: 'x'.repeat(600) }, 'jarbas', { taintedWrite: true }))).toBe('invalid_text');
    expect(repo.get(1)!.taintedWrite).toBeUndefined();
  });
});
