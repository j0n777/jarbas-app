import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { TASK_NOTE_MAX, type Task, type TaskDetail } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { connect } from './helpers/client';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('create_task with notes (Plan 3S-2: the hand-off summary as the first notes)', () => {
  it('creates the task with the notes in order, author user; audits task_created {taskId, project, notes}', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-task-notes-'));
    dirs.push(base);
    const d = await startDaemon({ dataDir: path.join(base, 'data'), factories: { pty: new FakeAdapterFactory() } });
    daemons.push(d);
    const ctl = await connect(d.port, d.controlToken);
    try {
      const t = (await ctl.request({ type: 'create_task', title: 'Corrige o login', notes: ['Objetivo: login', 'Próximos passos: testar'] })) as Task;
      const detail = (await ctl.request({ type: 'get_task', id: t.id })) as TaskDetail;
      // the repo's own "tarefa criada" system note comes first, then the given notes in order
      expect(detail.notes.map((n) => [n.author, n.text])).toEqual([['sistema', 'tarefa criada pelo usuário'], ['user', 'Objetivo: login'], ['user', 'Próximos passos: testar']]);
      const created = d.audit.list(100).filter((e) => e.action === 'task_created').map((e) => JSON.parse(e.detail));
      expect(created).toEqual([{ taskId: t.id, project: false, notes: 2 }]);
      const plain = (await ctl.request({ type: 'create_task', title: 'sem notas' })) as Task;
      expect(((await ctl.request({ type: 'get_task', id: plain.id })) as TaskDetail).notes.map((n) => n.author)).toEqual(['sistema']);
      // a note refused by the task rules: no task at all (never one with part of its notes)
      const before = ((await ctl.request({ type: 'list_tasks' })) as Task[]).length;
      await expect(ctl.request({ type: 'create_task', title: 'nota ruim', notes: ['ok', '​'] })).rejects.toThrow();
      expect(((await ctl.request({ type: 'list_tasks' })) as Task[]).length).toBe(before);
    } finally {
      ctl.close();
    }
  });
});

describe('add_task_note (a note written by the user)', () => {
  it('records it with author user; refuses empty, over the limit and an unknown task; the audit holds no text', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-add-note-'));
    dirs.push(base);
    const d = await startDaemon({ dataDir: path.join(base, 'data'), factories: { pty: new FakeAdapterFactory() } });
    daemons.push(d);
    const ctl = await connect(d.port, d.controlToken);
    const reader = await connect(d.port, d.readToken);
    try {
      const t = (await ctl.request({ type: 'create_task', title: 'com nota' })) as Task;
      const userNotes = async () => ((await ctl.request({ type: 'get_task', id: t.id })) as TaskDetail).notes.filter((n) => n.author === 'user').map((n) => n.text);
      await ctl.request({ type: 'add_task_note', id: t.id, text: 'ligar para o cliente secreto' });
      expect(await userNotes()).toEqual(['ligar para o cliente secreto']);
      await ctl.request({ type: 'add_task_note', id: t.id, text: 'x'.repeat(TASK_NOTE_MAX) });
      expect((await userNotes())[1]).toHaveLength(TASK_NOTE_MAX);
      for (const text of ['', '   ', 'x'.repeat(TASK_NOTE_MAX + 1)]) await expect(ctl.request({ type: 'add_task_note', id: t.id, text })).rejects.toThrow();
      await expect(ctl.request({ type: 'add_task_note', id: 999, text: 'oi' })).rejects.toThrow('a tarefa T999 não existe');
      await expect(reader.request({ type: 'add_task_note', id: t.id, text: 'intruso' })).rejects.toThrow('forbidden');
      expect(await userNotes()).toHaveLength(2);
      const updates = d.audit.list(100).filter((e) => e.action === 'task_updated').map((e) => JSON.parse(e.detail));
      expect(updates).toEqual([{ taskId: t.id, fields: ['note'] }, { taskId: t.id, fields: ['note'] }]);
      expect(JSON.stringify(d.audit.list(100))).not.toContain('cliente secreto');
    } finally {
      reader.close();
      ctl.close();
    }
  });
});
