import type { Routine, RoutinesState, Task } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { agoLabel, worldIndexLabel, LINE_MAX, NAME_MAX, PANEL_MAX, TASK_MAX, TRANSCRIPT_MAX, activeTasks, buildSessionPanels, clockLabel, deriveCoreState, lastLine, nextRoutines, panelState, pendingCardRows, projectLabel, transcriptRows, whenLabel } from '../../src/renderer/pages/hud/model';
import type { SessionView, UiState } from '../../src/renderer/state/types';

const sv = (id: string, over: Partial<SessionView> = {}): SessionView => ({
  id,
  nodeId: 'n',
  role: 'worker',
  status: 'running',
  createdAt: Number(id.replace(/\D/g, '')) || 1,
  updatedAt: 1,
  kind: 'pty',
  preset: 'claude-code',
  projectRoot: 'C:\\code\\meu-projeto',
  title: `sessão ${id}`,
  askingUser: false,
  ...over,
});
const map = (...ss: SessionView[]) => Object.fromEntries(ss.map((s) => [s.id, s]));

describe('lastLine: plain text, last non-empty line, truncated', () => {
  it('takes the last non-empty line and strips escape sequences and control characters', () => {
    expect(lastLine('primeira\r\n\u001b[32mverde\u001b[0m linha\r\n\r\n')).toBe('verde linha');
    expect(lastLine('a\u0007b\u0000c')).not.toMatch(/[\u0000-\u0008]/);
  });
  it('a carriage-return rewrite shows the newest text', () => {
    expect(lastLine('progresso 10%\rprogresso 99%')).toBe('progresso 99%');
  });
  it('empty or whitespace-only output has no line', () => {
    expect(lastLine('')).toBe('');
    expect(lastLine('  \r\n \t \n')).toBe('');
  });
  it('is truncated with an ellipsis and collapses runs of spaces', () => {
    const l = lastLine(`x${' '.repeat(5)}y ${'z'.repeat(500)}`);
    expect(l.length).toBeLessThanOrEqual(LINE_MAX);
    expect(l.startsWith('x y ')).toBe(true);
    expect(l.endsWith('…')).toBe(true);
  });
  it('markup stays text (the components render it as text)', () => {
    expect(lastLine('<img src=x onerror=alert(1)>')).toContain('<img');
  });
});

describe('session panels', () => {
  it('states: running/starting → rodando, waiting_user → aguardando, the rest → parada', () => {
    expect(panelState('running')).toBe('rodando');
    expect(panelState('starting')).toBe('rodando');
    expect(panelState('waiting_user')).toBe('aguardando');
    for (const s of ['done', 'stopped', 'error'] as const) expect(panelState(s)).toBe('parada');
  });
  it('only live worker sessions, oldest first; the project name comes from the registered project, else the folder', () => {
    const { panels, extra } = buildSessionPanels(
      map(sv('s2', { createdAt: 2, status: 'waiting_user' }), sv('s1', { createdAt: 1 }), sv('s3', { status: 'done' }), sv('b', { role: 'brain' }), sv('s4', { createdAt: 4, projectRoot: 'C:\\x\\outra\\' })),
      [{ root: 'C:\\code\\meu-projeto', name: 'Meu Projeto' }],
      new Map([['s1', 'linha']]),
    );
    expect(panels.map((p) => p.id)).toEqual(['s1', 's2', 's4']);
    expect(panels[0]).toMatchObject({ project: 'Meu Projeto', preset: 'claude-code', state: 'rodando', line: 'linha' });
    expect(panels[1]!.state).toBe('aguardando');
    expect(panels[2]!.project).toBe('outra');
    expect(extra).toBe(0);
  });
  it('at most PANEL_MAX; the rest is counted', () => {
    const many = Array.from({ length: PANEL_MAX + 3 }, (_, i) => sv(`s${i + 1}`, { createdAt: i + 1 }));
    const r = buildSessionPanels(map(...many), [], new Map());
    expect(r.panels).toHaveLength(PANEL_MAX);
    expect(r.extra).toBe(3);
  });
  it('names are sanitized and truncated', () => {
    const { panels } = buildSessionPanels(map(sv('s1', { title: `\u001b[31m${'n'.repeat(200)}\u001b[0m` })), [], new Map());
    expect(panels[0]!.name.length).toBeLessThanOrEqual(NAME_MAX);
    expect(panels[0]!.name).not.toContain('\u001b');
    expect(projectLabel('C:\\a\\b', [])).toBe('b');
  });
});

const task = (id: number, over: Partial<Task> = {}): Task =>
  ({ id, title: `t${id}`, projectRoot: null, cwd: null, branch: null, status: 'a_fazer', summary: '', card: null, createdAt: 1, updatedAt: 1, startedAt: null, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: id, sessionIds: [], ...over }) as Task;

describe('tasks, routines, cards, transcript', () => {
  it('active tasks: not closed, not archived; in progress first, then the most recent; capped with a count', () => {
    const r = activeTasks([task(1, { status: 'concluida' }), task(2, { archivedAt: 5 }), task(3), task(4, { status: 'em_andamento', lastActivityAt: 1 }), task(5, { status: 'cancelada' }), ...[6, 7, 8, 9, 10].map((i) => task(i))]);
    expect(r.rows.map((t) => t.id)).toEqual([4, 10, 9, 8, 7]);
    expect(r.rows[0]!.status).toBe('em andamento');
    expect(r.extra).toBe(7 - TASK_MAX + 0);
  });
  it('whenLabel', () => {
    const now = new Date(2026, 11, 7, 10, 0, 0);
    expect(whenLabel(now.getTime() + 12 * 60_000, now)).toBe('em 12 min');
    expect(whenLabel(now.getTime() + 20_000, now)).toBe('agora');
    expect(whenLabel(new Date(2026, 11, 7, 18, 5).getTime(), now)).toBe('hoje 18:05');
    expect(whenLabel(new Date(2026, 11, 8, 8, 0).getTime(), now)).toBe('amanhã 08:00');
    expect(whenLabel(new Date(2026, 11, 20, 8, 0).getTime(), now)).toBe('20/12 08:00');
  });
  const routine = (id: string, trigger: Routine['trigger'], over: Partial<Routine> = {}): Routine => ({ id, name: id, enabled: true, trigger, actions: [{ kind: 'briefing' }], ...over }) as Routine;
  it('next routines: only clock-driven, enabled ones, soonest first, a daily one already past today is tomorrow', () => {
    const now = new Date(2026, 11, 7, 10, 0, 0);
    const state = {
      routines: [
        routine('manha', { kind: 'daily', hour: 8, minute: 0 }),
        routine('tarde', { kind: 'daily', hour: 15, minute: 30 }),
        routine('off', { kind: 'daily', hour: 11, minute: 0 }, { enabled: false }),
        routine('frase', { kind: 'phrase', text: 'bom dia' }),
        routine('pulso', { kind: 'intervalo', minutes: 30 }, { nextRunAt: now.getTime() + 5 * 60_000 }),
        routine('sempulso', { kind: 'intervalo', minutes: 30 }),
      ],
    } as RoutinesState;
    const rows = nextRoutines(state, now);
    expect(rows.map((r) => r.id)).toEqual(['pulso', 'tarde', 'manha']);
    expect(rows[0]!.when).toBe('em 5 min');
    expect(rows[1]!.when).toBe('hoje 15:30');
    expect(rows[2]!.when).toBe('amanhã 08:00');
    expect(nextRoutines(undefined, now)).toEqual([]);
  });
  it('cards: Jarbas confirmations that have not expired plus Claude permissions, read-only, capped, counted in full', () => {
    const approvals = [
      { id: 'a', summary: 'abrir o projeto', createdAt: 1, expiresAt: 100 },
      { id: 'old', summary: 'velho', createdAt: 1, expiresAt: 10 },
    ];
    const permissionCards = [{ id: 'p1', tool: 'Bash', summary: 'rm -rf x' }, ...[2, 3, 4, 5].map((i) => ({ id: `p${i}`, tool: 'Edit', summary: `f${i}` }))];
    const r = pendingCardRows({ approvals, permissionCards } as unknown as Pick<UiState, 'approvals' | 'permissionCards'>, 50);
    expect(r.count).toBe(6);
    expect(r.rows).toHaveLength(4);
    expect(r.rows[0]).toMatchObject({ kind: 'jarbas', text: 'abrir o projeto' });
    expect(r.rows[1]).toMatchObject({ kind: 'claude', text: 'Bash: rm -rf x' });
  });
  it('cards: a codex session is named as Codex', () => {
    const state = { approvals: [], permissionCards: [{ id: 'p', sessionId: 's', tool: 'Bash', summary: 'ls' }], sessions: { s: { preset: 'codex' } } };
    expect(pendingCardRows(state as unknown as Pick<UiState, 'approvals' | 'permissionCards' | 'sessions'>, 0).rows[0]!.kind).toBe('codex');
  });
  it('transcript: the last lines of what was said and answered; partial blocks, failed lines, notes and errors are left out', () => {
    const conv = [
      { id: 1, kind: 'user', text: 'oi', at: 1 },
      { id: 2, kind: 'jarbas', text: 'parcial', at: 2, partial: true },
      { id: 3, kind: 'user', text: 'falhou', at: 3, failed: true },
      { id: 4, kind: 'note', text: 'nota', at: 4 },
      { id: 5, kind: 'jarbas', text: 'olá!', at: 5 },
      ...Array.from({ length: 10 }, (_, i) => ({ id: 10 + i, kind: i % 2 ? 'jarbas' : 'user', text: `m${i}`, at: 10 + i })),
    ] as unknown as UiState['conversation'];
    const rows = transcriptRows(conv);
    expect(rows).toHaveLength(TRANSCRIPT_MAX);
    expect(rows.map((r) => r.text)).toEqual(['m4', 'm5', 'm6', 'm7', 'm8', 'm9']);
    expect(transcriptRows(conv.slice(0, 5)).map((r) => [r.who, r.text])).toEqual([['voce', 'oi'], ['jarbas', 'olá!']]);
  });
});

describe('deriveCoreState: error > confirm > what Jarbas is doing > muted > idle', () => {
  const on = { enabled: true, muted: false };
  it('precedence', () => {
    expect(deriveCoreState({ reactor: 'error', pendingCards: 3, voice: on })).toBe('error');
    expect(deriveCoreState({ reactor: 'speaking', pendingCards: 1, voice: on })).toBe('confirm');
    expect(deriveCoreState({ reactor: 'thinking', pendingCards: 0, voice: on })).toBe('thinking');
    expect(deriveCoreState({ reactor: 'listening', pendingCards: 0, voice: { enabled: true, muted: true } })).toBe('listening');
    expect(deriveCoreState({ reactor: 'idle', pendingCards: 0, voice: { enabled: true, muted: true } })).toBe('muted');
    expect(deriveCoreState({ reactor: 'idle', pendingCards: 0, voice: { enabled: false, muted: false } })).toBe('muted');
    expect(deriveCoreState({ reactor: 'idle', pendingCards: 0, voice: undefined })).toBe('muted');
    expect(deriveCoreState({ reactor: 'idle', pendingCards: 0, voice: on })).toBe('idle');
  });
});

describe('clockLabel', () => {
  it('HH:MM and a pt-BR date', () => {
    const c = clockLabel(new Date(2026, 11, 7, 9, 5));
    expect(c.time).toBe('09:05');
    expect(c.date).toMatch(/segunda/i);
    expect(c.date).toMatch(/dezembro/i);
  });
});

describe('Mundo agora labels', () => {
  it('how long ago and the indexes that exist', () => {
    const now = 10 * 86_400_000;
    expect([0, -5, 12, 59, 60, 23 * 60, 49 * 60].map((min) => agoLabel(now - min * 60_000, now))).toEqual(['agora', 'agora', 'há 12 min', 'há 59 min', 'há 1 h', 'há 23 h', 'há 2 d']);
    expect([worldIndexLabel({ omega: 3, tension: 4 }), worldIndexLabel({ omega: 0 }), worldIndexLabel({ tension: 4 }), worldIndexLabel({})]).toEqual(['Índice Ω 3 de 5 · tensão 4 de 5', 'Índice Ω 0 de 5', 'Tensão 4 de 5', undefined]);
  });
});
