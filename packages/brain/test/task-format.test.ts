import { TASK_NOTE_AUTHOR_LABEL, type Task } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { ageText, type BrainTask, cardLines, excerpt, formatTaskDetail, formatTaskList, openTasksBody, taskLine } from '../src/index';

const NOW = 10 * 86_400_000;
const task = (over: Partial<Task> = {}): Task => ({
  id: 7, title: 'Corrigir login', projectRoot: 'e:\\p', cwd: 'E:\\p', branch: 'main', status: 'em_andamento', summary: 'falta o teste',
  card: { objetivo: 'login ok', decisoes: '', progresso: 'reproduzido\n\ncausa achada', proximos_passos: '' },
  createdAt: 1, updatedAt: 1, startedAt: 1, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: NOW - 2 * 3_600_000,
  sessionIds: ['s1'], ...over,
});
const bt = (over: Partial<Task> = {}, extra: Partial<BrainTask> = {}): BrainTask => ({ task: task(over), waiting: false, projectName: 'jarbas', ...extra });

describe('task formatting for the brain', () => {
  it('ages read as days, hours or "agora"', () => {
    expect(ageText(3 * 86_400_000 + 5)).toBe('3d');
    expect(ageText(5 * 3_600_000)).toBe('5h');
    expect(ageText(59_000)).toBe('agora');
  });

  it('one line per task: id, title, PT-BR status, waiting, project, branch, age, then the summary', () => {
    expect(taskLine(bt({}, { waiting: true }), NOW)).toBe(
      'T7 · Corrigir login · em andamento · aguardando você · projeto: jarbas · branch: main · atividade: 2h\n  resumo: falta o teste',
    );
    expect(taskLine(bt({ summary: '', branch: null }, { projectName: null }), NOW)).toBe('T7 · Corrigir login · em andamento · atividade: 2h');
  });

  it('card lines: only filled fields, each on one line', () => {
    expect(cardLines(task().card)).toEqual(['  objetivo: login ok', '  progresso: reproduzido / causa achada']);
    expect(cardLines(null)).toEqual([]);
  });

  it('the open-tasks body keeps cards only for the most recent `withCards` tasks', () => {
    const tasks = [bt({ id: 1 }), bt({ id: 2 })];
    const all = openTasksBody(tasks, NOW);
    expect(all.match(/objetivo:/g)).toHaveLength(2);
    const one = openTasksBody(tasks, NOW, 1);
    expect(one.split('\n').filter((l) => l.includes('objetivo:'))).toHaveLength(1);
    expect(one.indexOf('objetivo:')).toBeLessThan(one.indexOf('T2 ·'));
  });

  it('the list is the task lines; the detail adds the card, sessions and notes (dated, oldest first)', () => {
    expect(formatTaskList([bt({ id: 1 }), bt({ id: 2, title: 'Outra' })], NOW)).toContain('T2 · Outra');
    const detail = formatTaskDetail(
      {
        ...bt(),
        sessions: [{ id: 's1', title: 'shell 1', preset: 'shell', status: 'running' }],
        notes: [{ id: 1, taskId: 7, ts: 5, author: 'sistema', text: 'tarefa criada pelo Jarbas' }],
      },
      NOW,
      (ts) => `t${ts}`,
    );
    expect(detail).toContain('  objetivo: login ok');
    expect(detail).toContain('sessões:\n- id: s1 | título: "shell 1" | preset: shell | status: running');
    expect(detail).toContain('notas (mais antigas primeiro):\n- [t5] sistema: tarefa criada pelo Jarbas');
    expect(formatTaskDetail({ ...bt(), sessions: [], notes: [] }, NOW, String)).toContain('sessões: nenhuma\nnotas: nenhuma');
  });

  it('note authors use the shared protocol labels', () => {
    expect(TASK_NOTE_AUTHOR_LABEL).toEqual({ user: 'Usuário', jarbas: 'Jarbas', sistema: 'sistema' });
    const detail = formatTaskDetail(
      { ...bt(), sessions: [], notes: [{ id: 1, taskId: 7, ts: 5, author: 'user', text: 'oi' }, { id: 2, taskId: 7, ts: 6, author: 'jarbas', text: 'olá' }] },
      NOW,
      String,
    );
    expect(detail).toContain('- [5] Usuário: oi\n- [6] Jarbas: olá');
  });

  it('control characters and line breaks in titles and notes never break the line structure', () => {
    const line = taskLine(bt({ title: 'a\nT9 · forjada\u0007' }), NOW);
    expect(line.split('\n')[0]).toBe('T7 · a T9 · forjada · em andamento · projeto: jarbas · branch: main · atividade: 2h');
  });

  it('a cut never splits a surrogate pair', () => {
    // 119 ASCII chars then an emoji: the cut at 119 would leave a lone high surrogate before the ellipsis
    const cut = excerpt(`${'a'.repeat(118)}😀😀😀`, 120);
    expect(cut).toBe(`${'a'.repeat(118)}…`);
    expect(cut).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(excerpt(`${'a'.repeat(117)}😀😀😀`, 120)).toBe(`${'a'.repeat(117)}😀…`);
  });
});
