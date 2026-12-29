import { describe, expect, it } from 'vitest';
import {
  ClientMessage,
  ExportResult,
  ExportWindow,
  FRAME_HEAD,
  FRAME_PAD,
  frameRect,
  isClosedStatus,
  PROTOCOL_VERSION,
  ServerMessage,
  Task,
  TASK_NOTE_AUTHOR_LABEL,
  TASK_STATUS_LABEL,
  TaskCard,
  TaskChange,
  TaskDetail,
} from '../src/index';

const ok = (m: unknown) => ClientMessage.safeParse(m).success;
const task = {
  id: 7,
  title: 'Corrigir login',
  projectRoot: 'e:\\dev\\jarbas',
  cwd: 'E:\\dev\\jarbas',
  branch: 'main',
  status: 'em_andamento',
  summary: 'falta o teste do token',
  card: { objetivo: 'login volta a funcionar', decisoes: '', progresso: 'reproduzido', proximos_passos: 'corrigir o refresh' },
  createdAt: 1,
  updatedAt: 2,
  startedAt: 2,
  doneAt: null,
  cancelledAt: null,
  archivedAt: null,
  lastActivityAt: 2,
  sessionIds: ['s1'],
};

describe('protocol v5 (part 2) — tasks', () => {
  it('is on version 6 (Plan 3B)', () => {
    expect(PROTOCOL_VERSION).toBe(9);
  });

  it('has the five fixed statuses with PT-BR labels; concluded and cancelled are closed', () => {
    expect(TASK_STATUS_LABEL).toEqual({
      a_fazer: 'a fazer',
      em_andamento: 'em andamento',
      em_espera: 'em espera',
      concluida: 'concluída',
      cancelada: 'cancelada',
    });
    expect(['concluida', 'cancelada'].every((s) => isClosedStatus(s as never))).toBe(true);
    expect(['a_fazer', 'em_andamento', 'em_espera'].some((s) => isClosedStatus(s as never))).toBe(false);
  });

  it('bounds the card per field (400) and rejects unknown fields', () => {
    expect(TaskCard.safeParse(task.card).success).toBe(true);
    expect(TaskCard.safeParse({ ...task.card, objetivo: 'x'.repeat(401) }).success).toBe(false);
    expect(TaskCard.safeParse({ ...task.card, arquivar: true }).success).toBe(false);
  });

  it('validates a task and its detail (title ≤ 120, summary ≤ 200, ≤ 20 notes)', () => {
    expect(Task.safeParse(task).success).toBe(true);
    expect(Task.safeParse({ ...task, title: 'x'.repeat(121) }).success).toBe(false);
    expect(Task.safeParse({ ...task, summary: 'x'.repeat(201) }).success).toBe(false);
    expect(Task.safeParse({ ...task, status: 'arquivada' }).success).toBe(false);
    const note = { id: 1, taskId: 7, ts: 1, author: 'sistema', text: 'tarefa criada' };
    expect(TaskDetail.safeParse({ task, notes: [note] }).success).toBe(true);
    expect(TaskDetail.safeParse({ task, notes: Array.from({ length: 21 }, (_, i) => ({ ...note, id: i + 1 })) }).success).toBe(false);
    expect(TaskDetail.safeParse({ task, notes: [{ ...note, author: 'outro' }] }).success).toBe(false);
  });

  it('accepts the task messages within their bounds', () => {
    expect(ok({ type: 'list_tasks', reqId: 'r' })).toBe(true);
    expect(ok({ type: 'list_tasks', reqId: 'r', includeArchived: true })).toBe(true);
    expect(ok({ type: 'get_task', reqId: 'r', id: 7 })).toBe(true);
    expect(ok({ type: 'get_task', reqId: 'r', id: 0 })).toBe(false);
    expect(ok({ type: 'create_task', reqId: 'r', title: 'x' })).toBe(true);
    expect(ok({ type: 'create_task', reqId: 'r', title: '' })).toBe(false);
    expect(ok({ type: 'create_task', reqId: 'r', title: 'x'.repeat(1001) })).toBe(false);
    expect(ok({ type: 'create_task', reqId: 'r', title: 'x', projectRoot: 'C:\\p' })).toBe(true);
    expect(ok({ type: 'update_task', reqId: 'r', id: 7, status: 'concluida' })).toBe(true);
    expect(ok({ type: 'update_task', reqId: 'r', id: 7, status: 'arquivada' })).toBe(false);
    expect(ok({ type: 'archive_task', reqId: 'r', id: 7, archived: true })).toBe(true);
    expect(ok({ type: 'archive_task', reqId: 'r', id: 7 })).toBe(false);
    expect(ok({ type: 'archive_task', reqId: 'r', id: 7, archived: true, auto: true })).toBe(true);
    expect(ok({ type: 'archive_task', reqId: 'r', id: 7, archived: true, auto: 'x' })).toBe(false);
    expect(ok({ type: 'delete_task', reqId: 'r', id: 7 })).toBe(true);
    expect(ok({ type: 'link_session', reqId: 'r', taskId: 7, sessionId: 's1' })).toBe(true);
    expect(ok({ type: 'unlink_session', reqId: 'r', taskId: 7, sessionId: 's1' })).toBe(true);
    expect(ok({ type: 'unlink_session', reqId: 'r', sessionId: 's1' })).toBe(false);
  });

  it('export_obsidian: a folder, and at most 1000 bounded windows (default none)', () => {
    expect(ClientMessage.parse({ type: 'export_obsidian', reqId: 'r', folder: 'C:\\cofre' })).toMatchObject({ windows: [] });
    const w = { sessionId: 's1', x: 10, y: -20, w: 720, h: 420 };
    expect(ok({ type: 'export_obsidian', reqId: 'r', folder: 'C:\\cofre', windows: [w] })).toBe(true);
    expect(ExportWindow.safeParse({ ...w, w: 49 }).success).toBe(false);
    expect(ExportWindow.safeParse({ ...w, x: Number.NaN }).success).toBe(false);
    expect(ExportWindow.safeParse({ ...w, extra: 1 }).success).toBe(false);
    expect(ok({ type: 'export_obsidian', reqId: 'r', folder: 'C:\\cofre', windows: Array.from({ length: 1001 }, () => w) })).toBe(false);
  });

  it('validates the task_update push', () => {
    const push = (m: unknown) => ServerMessage.safeParse(m).success;
    expect(TaskChange.safeParse({ kind: 'upsert', task }).success).toBe(true);
    expect(push({ type: 'task_update', change: { kind: 'upsert', task } })).toBe(true);
    expect(push({ type: 'task_update', change: { kind: 'deleted', id: 7 } })).toBe(true);
    expect(push({ type: 'task_update', change: { kind: 'deleted', id: 0 } })).toBe(false);
  });
});

describe('TASK_NOTE_AUTHOR_LABEL', () => {
  it('labels every note author in PT-BR (shared by the brain and the Obsidian export)', () => {
    expect(TASK_NOTE_AUTHOR_LABEL).toEqual({ user: 'Usuário', jarbas: 'Jarbas', sistema: 'sistema' });
  });
});

describe('frameRect (shared by the desktop canvas and the Obsidian export)', () => {
  it('bounding box of the windows plus padding, with the header on top', () => {
    const win = (x: number, y: number) => ({ x, y, w: 720, h: 420 });
    expect(frameRect([win(0, 100), win(800, 100)])).toEqual({ x: -FRAME_PAD, y: 100 - FRAME_HEAD, w: 1520 + 2 * FRAME_PAD, h: 420 + FRAME_HEAD + FRAME_PAD });
    expect(frameRect([win(10, 20)])).toEqual({ x: 10 - FRAME_PAD, y: 20 - FRAME_HEAD, w: 720 + 2 * FRAME_PAD, h: 420 + FRAME_HEAD + FRAME_PAD });
    expect(() => frameRect([])).toThrow(RangeError);
  });
});

describe('ExportResult', () => {
  it('counts the files written, the foreign files left untouched and the failed ones (0 when absent)', () => {
    expect(ExportResult.parse({ dir: 'C:\\cofre\\Jarbas', files: 3 })).toEqual({ dir: 'C:\\cofre\\Jarbas', files: 3, skipped: 0, failed: 0 });
    expect(ExportResult.safeParse({ dir: 'C:\\cofre\\Jarbas', files: 3, skipped: -1 }).success).toBe(false);
    expect(ExportResult.safeParse({ dir: 'C:\\cofre\\Jarbas', files: 3, failed: -1 }).success).toBe(false);
  });
});
