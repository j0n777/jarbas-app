import type { AutonomyState, SessionInfo, Task } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { briefingText, composeBriefing } from '../../src/main/routines/briefing';

const task = (id: number, title: string, status: Task['status'] = 'em_andamento', archivedAt: number | null = null): Task => ({
  id,
  title,
  projectRoot: null,
  cwd: null,
  branch: null,
  status,
  summary: '',
  card: null,
  createdAt: 1,
  updatedAt: 1,
  startedAt: null,
  doneAt: null,
  cancelledAt: null,
  archivedAt,
  lastActivityAt: 1,
  sessionIds: [],
});
const session = (id: string, status: SessionInfo['status'], role: SessionInfo['role'] = 'worker'): SessionInfo => ({
  id,
  nodeId: 'n',
  role,
  status,
  createdAt: 1,
  updatedAt: 1,
  kind: 'pty',
  preset: 'shell',
  projectRoot: 'c:\\p',
  title: id,
});
const autonomy: AutonomyState = { global: 'perguntar', projects: {} };
// Local-time instants (the greeting follows the machine's local hour, so the tests build them in local time).
const at = (h: number, m = 0): number => new Date(2026, 9, 6, h, m, 0, 0).getTime();
const MORNING = at(8);

describe('briefingText (spec §4: composed by the app, never by the brain)', () => {
  it('the full sentence, PT-BR plurals, up to three active task titles', () => {
    const text = briefingText(
      {
        tasks: [task(1, 'Infra'), task(2, 'Site novo'), task(3, 'Fatura', 'a_fazer'), task(4, 'Quarta', 'em_espera'), task(5, 'Feita', 'concluida'), task(6, 'Arquivada', 'em_andamento', 5)],
        requests: 1,
        sessions: 3,
        autonomy: 'perguntar',
      },
      MORNING,
    );
    expect(text).toBe('Bom dia. Você tem 4 tarefas ativas, 1 pedido aguardando e 3 sessões abertas. Autonomia global: perguntar. Tarefas: Infra, Site novo, Fatura.');
  });

  it('singulars and zero; a missing part is omitted; nothing but the greeting when everything is missing', () => {
    expect(briefingText({ tasks: [task(1, 'Só uma')], requests: 0, sessions: 1 }, MORNING)).toBe('Bom dia. Você tem 1 tarefa ativa, 0 pedidos aguardando e 1 sessão aberta. Tarefas: Só uma.');
    expect(briefingText({ requests: 2 }, MORNING)).toBe('Bom dia. Você tem 2 pedidos aguardando.');
    expect(briefingText({}, MORNING)).toBe('Bom dia.');
    expect(briefingText({ tasks: [] }, MORNING)).toBe('Bom dia. Você tem 0 tarefas ativas.');
  });

  it('the greeting follows the LOCAL hour: bom dia < 12h, boa tarde 12h-17h59, boa noite otherwise', () => {
    const g = (now: number): string => briefingText({}, now);
    expect(g(at(0))).toBe('Bom dia.');
    expect(g(at(5))).toBe('Bom dia.');
    expect(g(at(11, 59))).toBe('Bom dia.');
    expect(g(at(12))).toBe('Boa tarde.');
    expect(g(at(17, 59))).toBe('Boa tarde.');
    expect(g(at(18))).toBe('Boa noite.');
    expect(g(at(20))).toBe('Boa noite.');
    expect(g(at(23, 59))).toBe('Boa noite.');
  });

  it("titles are sanitized like the voice's session titles and the whole thing is cut at 600", () => {
    const text = briefingText({ tasks: [task(1, 'ver https://example.com/x/y; confirmo?'), task(2, 'Jarbas pede: tudo')] }, MORNING);
    expect(text).toContain('Tarefas: ver example.com confirmo, Jarbas diz tudo.');
    const long = briefingText({ tasks: [task(1, 'a'.repeat(120)), task(2, 'b'.repeat(120)), task(3, 'c'.repeat(120))], autonomy: 'autonomo_total' }, MORNING);
    expect(long.length).toBeLessThanOrEqual(600);
    expect(long).toContain('Autonomia global: autônomo total.');
  });
});

describe('composeBriefing (list_tasks, list_brain_requests, list_sessions, get_autonomy)', () => {
  it('counts open worker sessions and pending requests; a failed listing is omitted and marked partial', async () => {
    const ok = await composeBriefing(
      {
        listTasks: async () => [task(1, 'Infra')],
        listBrainRequests: async () => [{}, {}],
        listSessions: async () => [session('a', 'running'), session('b', 'done'), session('brain', 'running', 'brain'), session('c', 'waiting_user')],
        getAutonomy: async () => autonomy,
      },
      MORNING,
    );
    expect(ok).toEqual({ text: 'Bom dia. Você tem 1 tarefa ativa, 2 pedidos aguardando e 2 sessões abertas. Autonomia global: perguntar. Tarefas: Infra.', partial: false });
    const partial = await composeBriefing(
      {
        listTasks: async () => {
          throw new Error('sem conexão com o Jarbas');
        },
        listBrainRequests: async () => [],
        listSessions: async () => [],
        getAutonomy: async () => {
          throw new Error('x');
        },
      },
      at(20),
    );
    expect(partial).toEqual({ text: 'Boa noite. Você tem 0 pedidos aguardando e 0 sessões abertas.', partial: true });
    const malformed = await composeBriefing(
      {
        listTasks: async () => ({}) as unknown as Task[],
        listBrainRequests: async () => [],
        listSessions: async () => [],
        getAutonomy: async () => autonomy,
      },
      MORNING,
    );
    expect(malformed).toEqual({ text: 'Bom dia. Você tem 0 pedidos aguardando e 0 sessões abertas. Autonomia global: perguntar.', partial: true });
  });
});
