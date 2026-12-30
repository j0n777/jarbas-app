import { describe, expect, it } from 'vitest';
import type { SessionInfo, Task } from '@jarbas/protocol';
import { composeRecap } from '../../src/main/routines/briefing';

const NOW = new Date(2026, 11, 30, 19, 0).getTime();
const EARLIER = new Date(2026, 11, 30, 9, 0).getTime();
const YESTERDAY = new Date(2026, 11, 29, 23, 0).getTime();
const task = (title: string, status: Task['status'], doneAt: number | null = null): Task => ({ title, status, doneAt, archivedAt: null }) as unknown as Task;
const session = (title: string, status: SessionInfo['status'], updatedAt = EARLIER, role = 'worker'): SessionInfo => ({ title, status, updatedAt, role }) as unknown as SessionInfo;
const src = (tasks: Task[], sessions: SessionInfo[], requests = 0) => ({ listTasks: async () => tasks, listSessions: async () => sessions, listBrainRequests: async () => Array.from({ length: requests }, () => ({})) });

describe('composeRecap', () => {
  it("'morning': what waits for the user and what finished today", async () => {
    const r = await composeRecap(src([], [session('site', 'done'), session('api', 'error'), session('velha', 'done', YESTERDAY), session('cérebro', 'done', EARLIER, 'brain'), session('x', 'waiting_user')], 2), 'morning', NOW);
    expect(r.partial).toBe(false);
    expect(r.lines).toEqual(['Esperando você: 2 pedidos e 1 sessão.', 'Hoje terminou 1 sessão: site.', '1 sessão parou com erro: api.']);
  });
  it("'morning' with nothing", async () => {
    expect((await composeRecap(src([], []), 'morning', NOW)).lines).toEqual(['Nada esperando você.', 'Nenhuma sessão terminou hoje.']);
  });
  it("'day': done today, still running, what waits for tomorrow", async () => {
    const tasks = [task('nota', 'concluida', EARLIER), task('antiga', 'concluida', YESTERDAY), task('deploy', 'em_andamento'), task('imposto', 'a_fazer'), task('resposta', 'em_espera'), task('fora', 'cancelada')];
    const r = await composeRecap(src(tasks, [session('build', 'running'), session('pronta', 'done')], 1), 'day', NOW);
    expect(r.lines).toEqual(['Hoje você concluiu 1 tarefa: nota.', 'Ainda rodando: 1 sessão e 1 tarefa em andamento.', 'Para amanhã ficam 2 tarefas e 1 pedido aguardando: imposto, resposta.']);
  });
  it('a listing that fails is left out and marks the recap partial', async () => {
    const r = await composeRecap({ ...src([], []), listSessions: async () => Promise.reject(new Error('x')) }, 'morning', NOW);
    expect(r.partial).toBe(true);
    expect(r.lines).toEqual(['Nada esperando você.']);
  });
});
