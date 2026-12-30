// @vitest-environment jsdom
import { JARVIS_ROUTINE, type Project, ROUTINE_PRESETS, ROUTINE_PRESET_LABEL, ROUTINE_SITES_MAX, type Routine, type RoutinesState, type SkillView, type Task } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JARVIS_CREATED, MUSIC_LINK_PROBLEM, NEWS_SOURCES_PROBLEM, RESTORING_PROBLEM, RoutinesDialog, SITES_PROBLEM } from '../../src/renderer/dialogs/Routines';
import { PRESETS } from '../../src/renderer/dialogs/validate';
import { JARVIS_LIST_FULL } from '../../src/renderer/routines/jarvis';
import type { RoutineActions } from '../../src/renderer/routines/actions';
import { INVALID_ROUTINE, NO_STATE, ROUTINE_PROBLEM_LABEL, SKILL_ARGS_PROBLEM } from '../../src/renderer/routines/model';
import { undoDeletes } from '../../src/renderer/undo/undo-delete';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  undoDeletes.reset();
  cleanup();
  vi.useRealTimers();
});

const samples: Routine[] = [
  { id: 'bom-dia-jarbas', name: 'Bom dia, Jarbas', enabled: false, trigger: { kind: 'phrase', text: 'bom dia Jarbas' }, actions: [{ kind: 'briefing' }] },
  { id: 'tres-palmas', name: 'Três palmas', enabled: false, trigger: { kind: 'claps3' }, actions: [{ kind: 'speak', text: 'Pois não.' }, { kind: 'briefing' }] },
];
const project: Project = { root: 'c:\\work\\app', displayRoot: 'C:\\Work\\App', realRoot: 'C:\\Work\\App', name: 'app', createdAt: 1 };
const task: Task = { id: 7, title: 'Infra', projectRoot: null, cwd: null, branch: null, status: 'em_andamento', summary: '', card: null, createdAt: 1, updatedAt: 1, startedAt: null, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: 1, sessionIds: [] };
const uiState = (routines: RoutinesState | undefined): UiState => ({ ...initialState, conn: 'open', projects: [project], tasks: [task], autonomy: { global: 'perguntar', projects: {} }, ...(routines ? { routines } : {}) });

// null = no routines_state yet (undefined would take the default list)
function mount(routines: RoutinesState | null = { routines: samples }) {
  const actions = { set: vi.fn(), delete: vi.fn(), run: vi.fn(), stop: vi.fn(), search: vi.fn<RoutineActions['search']>(async () => ({ status: 'closed', tracks: [] })) } satisfies RoutineActions;
  const onClose = vi.fn();
  const r = render(<RoutinesDialog state={uiState(routines ?? undefined)} actions={actions} onClose={onClose} trustedOnly={false} />);
  const push = (n: RoutinesState) => r.rerender(<RoutinesDialog state={uiState(n)} actions={actions} onClose={onClose} trustedOnly={false} />);
  // main refused a save or delete: the same routines, only the refusal count moves
  const state = uiState(routines ?? undefined);
  const refuse = () => r.rerender(<RoutinesDialog state={{ ...state, routinesRefused: 1 }} actions={actions} onClose={onClose} trustedOnly={false} />);
  return { actions, onClose, push, refuse };
}
const btn = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement | HTMLSelectElement;
const set = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

describe('RoutinesDialog (spec §7)', () => {
  it('before any routines_state: the unavailable view, nothing else', () => {
    mount(null);
    expect(screen.getByText(NO_STATE)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Nova rotina' })).toBeNull();
  });

  it('lists each routine with what starts it, what it does and a labelled switch; nothing is sent on mount', () => {
    const t = mount();
    const list = screen.getByRole('list', { name: 'Rotinas configuradas' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('Bom dia, Jarbas');
    expect(items[0]!.textContent).toContain('frase “bom dia Jarbas”');
    expect(items[0]!.textContent).toContain('Faz: resumo do dia');
    expect(items[1]!.textContent).toContain('três palmas');
    expect(items[1]!.textContent).toContain('Faz: falar “Pois não.”, depois resumo do dia');
    expect((screen.getByRole('checkbox', { name: 'Ligada: Três palmas' }) as HTMLInputElement).checked).toBe(false);
    expect(t.actions.set).not.toHaveBeenCalled();
    expect(t.actions.run).not.toHaveBeenCalled();
  });

  it('the switch sends routines_set with enabled flipped (no lastRunAt) and is held until the next routines_state', () => {
    const t = mount({ routines: [{ ...samples[1]!, lastRunAt: 5 }] });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ligada: Três palmas' }));
    expect(t.actions.set).toHaveBeenCalledWith({ id: 'tres-palmas', name: 'Três palmas', enabled: true, trigger: { kind: 'claps3' }, actions: samples[1]!.actions });
    expect((screen.getByRole('checkbox', { name: 'Ligada: Três palmas' }) as HTMLInputElement).disabled).toBe(true);
    t.push({ routines: [{ ...samples[1]!, enabled: true, lastRunAt: 5 }] });
    const cb = screen.getByRole('checkbox', { name: 'Ligada: Três palmas' }) as HTMLInputElement;
    expect(cb.checked).toBe(true);
    expect(cb.disabled).toBe(false);
  });

  it('"Executar agora" sends routines_run once and stays held until routines_state arrives (or 4 s)', () => {
    vi.useFakeTimers();
    const t = mount();
    fireEvent.click(btn('Executar agora: Três palmas'));
    fireEvent.click(btn('Executar agora: Três palmas'));
    expect(t.actions.run).toHaveBeenCalledTimes(1);
    expect(t.actions.run).toHaveBeenCalledWith('tres-palmas');
    expect(btn('Executar agora: Três palmas').disabled).toBe(true);
    t.push({ routines: samples, running: 'tres-palmas' });
    expect(screen.getByText(/rodando/).textContent).toContain('Três palmas');
    t.push({ routines: samples });
    expect(btn('Executar agora: Três palmas').disabled).toBe(false);
    fireEvent.click(btn('Executar agora: Bom dia, Jarbas'));
    act(() => vi.advanceTimersByTime(4000));
    expect(btn('Executar agora: Bom dia, Jarbas').disabled).toBe(false);
  });

  it('a routine pending deletion is switched off at once (it must not fire) and "Desfazer" switches it back on', () => {
    vi.useFakeTimers();
    const on = { ...samples[0]!, enabled: true };
    const t = mount({ routines: [on, samples[1]!] });
    fireEvent.click(btn('Apagar: Bom dia, Jarbas'), { detail: 1 });
    expect(t.actions.set).toHaveBeenCalledTimes(1);
    expect(t.actions.set).toHaveBeenCalledWith(expect.objectContaining({ id: 'bom-dia-jarbas', enabled: false }));
    expect(t.actions.delete).not.toHaveBeenCalled();
    fireEvent.click(btn('Desfazer'));
    expect(t.actions.set).toHaveBeenCalledTimes(2);
    expect(t.actions.set).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'bom-dia-jarbas', enabled: true }));
    act(() => vi.advanceTimersByTime(31_000));
    expect(t.actions.delete).not.toHaveBeenCalled();
    // a routine that was already off is not touched: nothing to switch off, nothing to switch back
    fireEvent.click(btn('Apagar: Três palmas'), { detail: 1 });
    expect(t.actions.set).toHaveBeenCalledTimes(2);
    fireEvent.click(btn('Desfazer'));
    expect(t.actions.set).toHaveBeenCalledTimes(2);
  });

  it('a new routine never takes the id of one still waiting out its delete', () => {
    vi.useFakeTimers();
    const t = mount({ routines: [{ ...samples[0]!, id: 'rotina-1' }, { ...samples[1]!, id: 'rotina-2' }] });
    fireEvent.click(btn('Apagar: Bom dia, Jarbas'), { detail: 1 });
    fireEvent.click(btn('Nova rotina'));
    set('Nome', 'Outra');
    set('Frase', 'boa noite jarbas');
    set('Texto da ação 1', 'Olá.');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenCalled();
    expect(t.actions.set.mock.calls.at(-1)![0]).toMatchObject({ id: 'rotina-3' });
  });

  it('"Apagar" is ONE real click: the routine leaves the list, "Desfazer" for 30 s, and main deletes it only after that', () => {
    vi.useFakeTimers();
    const t = mount();
    // real single mouse clicks only (isRealClick, as the Tarefas dialog): a keyboard "click" (detail 0) does nothing
    fireEvent.click(btn('Apagar: Bom dia, Jarbas'), { detail: 0 });
    fireEvent.click(btn('Apagar: Bom dia, Jarbas'), { detail: 2 });
    expect(screen.queryByRole('button', { name: 'Desfazer' })).toBeNull();
    fireEvent.click(btn('Apagar: Bom dia, Jarbas'), { detail: 1 });
    expect(screen.queryByRole('button', { name: 'Apagar: Bom dia, Jarbas' })).toBeNull();
    expect(screen.getByText('Rotina “Bom dia, Jarbas” apagada.')).toBeTruthy();
    expect(t.actions.delete).not.toHaveBeenCalled();
    // Desfazer: back in the list, never deleted
    fireEvent.click(btn('Desfazer'));
    expect(btn('Apagar: Bom dia, Jarbas')).toBeTruthy();
    act(() => vi.advanceTimersByTime(31_000));
    expect(t.actions.delete).not.toHaveBeenCalled();
    // not undone: deleted after 30 s
    fireEvent.click(btn('Apagar: Bom dia, Jarbas'), { detail: 1 });
    act(() => vi.advanceTimersByTime(29_000));
    expect(t.actions.delete).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1_500));
    expect(t.actions.delete).toHaveBeenCalledTimes(1);
    expect(t.actions.delete).toHaveBeenCalledWith('bom-dia-jarbas');
  });

  it('new routine: the editor validates with the same rules — six words, a reserved phrase and a duplicate are refused with fixed labels; nothing sent', () => {
    const t = mount();
    fireEvent.click(btn('Nova rotina'));
    expect(screen.getByRole('heading', { name: 'Nova rotina' })).toBeTruthy();
    set('Nome', 'Teste');
    set('Frase', 'um dois tres quatro cinco seis');
    set('Texto da ação 1', 'Olá.');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(ROUTINE_PROBLEM_LABEL.phrase_words);
    set('Frase', 'cancela');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(ROUTINE_PROBLEM_LABEL.phrase_reserved);
    set('Frase', 'BOM DIA, JARBAS!');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(ROUTINE_PROBLEM_LABEL.phrase_duplicate);
    set('Frase', 'boa noite jarbas');
    set('Texto da ação 1', '');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(INVALID_ROUTINE);
    expect(t.actions.set).not.toHaveBeenCalled();
  });

  it('new routine saved: routines_set with the RoutineInput (id rotina-1, on by default), then back to the list after routines_state', () => {
    const t = mount();
    fireEvent.click(btn('Nova rotina'));
    set('Nome', 'Boa noite');
    set('Frase', 'boa noite Jarbas');
    set('Ação 1', 'brain_say');
    set('Texto da ação 1', 'resuma o dia');
    fireEvent.click(btn('Adicionar ação'));
    set('Ação 2', 'lower_autonomy');
    set('Nível da ação 2', 'planejar');
    fireEvent.click(btn('Adicionar ação'));
    set('Ação 3', 'open_project');
    set('Projeto da ação 3', 'c:\\work\\app');
    fireEvent.click(btn('Adicionar ação'));
    set('Ação 4', 'focus_task');
    set('Tarefa da ação 4', '7');
    fireEvent.click(btn('Adicionar ação'));
    set('Ação 5', 'voice');
    set('Voz da ação 5', 'mute');
    fireEvent.click(btn('Remover ação 5'));
    fireEvent.click(btn('Salvar'));
    const sent = { id: 'rotina-1', name: 'Boa noite', enabled: true, trigger: { kind: 'phrase', text: 'boa noite Jarbas' }, actions: [{ kind: 'brain_say', text: 'resuma o dia' }, { kind: 'lower_autonomy', level: 'planejar' }, { kind: 'open_project', projectId: 'c:\\work\\app' }, { kind: 'focus_task', taskId: 7 }] };
    expect(t.actions.set).toHaveBeenCalledWith(sent);
    expect(screen.queryByRole('alert')).toBeNull();
    t.push({ routines: [...samples, sent as Routine] });
    expect(screen.getByRole('list', { name: 'Rotinas configuradas' })).toBeTruthy();
    expect(screen.getByText(/abrir sessão do projeto app/)).toBeTruthy();
    expect(screen.getByText(/trazer a tarefa Infra à frente/)).toBeTruthy();
  });

  it('editing: daily hour/minute and the start trigger; the id is kept; a second claps3 is refused', () => {
    const t = mount();
    fireEvent.click(btn('Editar: Bom dia, Jarbas'));
    expect(screen.getByRole('heading', { name: 'Editar rotina' })).toBeTruthy();
    set('Gatilho', 'daily');
    set('Hora', '8');
    set('Minuto', '30');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenLastCalledWith({ ...samples[0]!, trigger: { kind: 'daily', hour: 8, minute: 30 } });
    t.push({ routines: samples });
    fireEvent.click(btn('Editar: Bom dia, Jarbas'));
    set('Gatilho', 'claps3');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(ROUTINE_PROBLEM_LABEL.claps3_duplicate);
    set('Gatilho', 'start');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenLastCalledWith({ ...samples[0]!, trigger: { kind: 'start' } });
    fireEvent.click(btn('Cancelar'));
    expect(screen.getByRole('list', { name: 'Rotinas configuradas' })).toBeTruthy();
  });

  it('a routines_state that answers no save (a routine started by voice) keeps the draft; a save main never answers frees the editor after 4 s', () => {
    vi.useFakeTimers();
    const t = mount();
    fireEvent.click(btn('Nova rotina'));
    set('Nome', 'Rascunho');
    t.push({ routines: samples, running: 'tres-palmas' });
    expect((field('Nome') as HTMLInputElement).value).toBe('Rascunho');
    set('Frase', 'boa tarde jarbas');
    set('Texto da ação 1', 'Oi.');
    fireEvent.click(btn('Salvar'));
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenCalledTimes(1);
    expect(btn('Salvar').disabled).toBe(true);
    act(() => vi.advanceTimersByTime(4000));
    expect(btn('Salvar').disabled).toBe(false);
    expect((field('Nome') as HTMLInputElement).value).toBe('Rascunho');
  });

  it('a stored project root no longer registered shows as "(projeto removido)" and is what Salvar sends', () => {
    const r: Routine = { id: 'abrir', name: 'Abrir', enabled: false, trigger: { kind: 'start' }, actions: [{ kind: 'open_project', projectId: 'c:\\gone' }] };
    const t = mount({ routines: [r] });
    fireEvent.click(btn('Editar: Abrir'));
    const sel = field('Projeto da ação 1') as HTMLSelectElement;
    expect(sel.value).toBe('c:\\gone');
    expect(sel.selectedOptions[0]!.textContent).toBe('(projeto removido)');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenCalledWith(r);
  });

  it('a stored task that is not open shows as "#N (não encontrada)" and is what Salvar sends', () => {
    const r: Routine = { id: 'foco', name: 'Foco', enabled: false, trigger: { kind: 'start' }, actions: [{ kind: 'focus_task', taskId: 99 }] };
    const t = mount({ routines: [r] });
    fireEvent.click(btn('Editar: Foco'));
    const sel = field('Tarefa da ação 1') as HTMLSelectElement;
    expect(sel.value).toBe('99');
    expect(sel.selectedOptions[0]!.textContent).toBe('#99 (não encontrada)');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenCalledWith(r);
  });

  it('an emptied Hora or Minuto is refused (INVALID_ROUTINE), never saved as 00', () => {
    const t = mount();
    fireEvent.click(btn('Editar: Bom dia, Jarbas'));
    set('Gatilho', 'daily');
    set('Hora', '');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(INVALID_ROUTINE);
    set('Hora', '7');
    set('Minuto', '');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(INVALID_ROUTINE);
    expect(t.actions.set).not.toHaveBeenCalled();
  });

  it('at 20 routines "Nova rotina" is disabled; Escape closes the list; Fechar too', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...samples[0]!, id: `r-${i}`, trigger: { kind: 'daily' as const, hour: 9, minute: i } }));
    const t = mount({ routines: many });
    expect(btn('Nova rotina').disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(t.onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(btn('Fechar'));
    expect(t.onClose).toHaveBeenCalledTimes(2);
  });

  it('main\'s answer frees the dialog in the very render that shows it: an Escape right after routines_state closes (fix wave 1: the hold used to end one passive effect later, so an Escape in between was swallowed)', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const actions = { set: vi.fn(), delete: vi.fn(), run: vi.fn(), stop: vi.fn(), search: vi.fn<RoutineActions['search']>(async () => ({ status: 'closed', tracks: [] })) } satisfies RoutineActions;
    const onClose = vi.fn();
    const view = (routines: RoutinesState) => <RoutinesDialog state={uiState(routines)} actions={actions} onClose={onClose} />;
    act(() => root.render(view({ routines: samples })));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ligada: Três palmas' }));
    expect(screen.getByRole('dialog').getAttribute('aria-busy')).toBe('true');
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      // routines_state rendered the way the store does it (a sync render), and nothing else runs before the key: no act, no timers
      flushSync(() => root.render(view({ routines: [samples[0]!, { ...samples[1]!, enabled: true }] })));
      const cb = screen.getByRole('checkbox', { name: 'Ligada: Três palmas' }) as HTMLInputElement;
      expect(cb.checked).toBe(true);
      expect(cb.disabled).toBe(false);
      expect(screen.getByRole('dialog').getAttribute('aria-busy')).toBeNull();
      screen.getByRole('dialog').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = true;
      act(() => root.unmount());
      container.remove();
    }
  });
});

const skillView = (nome: string, patch: Partial<SkillView> = {}): SkillView => ({ nome, descricao: `faz ${nome}`, origem: 'proposta', versao: 'a'.repeat(12), disponivelParaSessoes: true, automatica: false, estado: 'ok', instaladaEm: 1, fonte: null, ...patch });

describe('RoutinesDialog: the "Rodar skill" action (Front 4)', () => {
  function mountSkills(routines: RoutinesState, skills: SkillView[]) {
    const actions = { set: vi.fn(), delete: vi.fn(), run: vi.fn(), stop: vi.fn(), search: vi.fn<RoutineActions['search']>(async () => ({ status: 'closed', tracks: [] })) } satisfies RoutineActions;
    render(<RoutinesDialog state={{ ...uiState(routines), skills }} actions={actions} onClose={vi.fn()} />);
    return actions;
  }
  const root = 'c:' + '\\' + 'work' + '\\' + 'app';

  it('lists only installed, intact skills that are on for sessions; saving sends the exact name, project and request', () => {
    const actions = mountSkills({ routines: samples }, [skillView('eco'), skillView('desligada', { disponivelParaSessoes: false }), skillView('alterada', { estado: 'alterada_fora' })]);
    fireEvent.click(btn('Nova rotina'));
    set('Nome', 'Rodar eco');
    set('Frase', 'roda o eco');
    set('Ação 1', 'run_skill');
    const options = Array.from((field('Skill da ação 1') as HTMLSelectElement).options).map((o) => o.value);
    expect(options).toEqual(['', 'eco']);
    set('Skill da ação 1', 'eco');
    set('Projeto da ação 1', root);
    set('Pedido da ação 1', 'resuma o dia');
    fireEvent.click(btn('Salvar'));
    expect(actions.set).toHaveBeenCalledWith({ id: 'rotina-1', name: 'Rodar eco', enabled: true, trigger: { kind: 'phrase', text: 'roda o eco' }, actions: [{ kind: 'run_skill', skill: 'eco', projectId: root, args: 'resuma o dia' }] });
  });

  it('a request with quote, % or ! is refused (a line break cannot even be typed in the field) with the one-line rule; nothing is sent', () => {
    const actions = mountSkills({ routines: samples }, [skillView('eco')]);
    fireEvent.click(btn('Nova rotina'));
    set('Nome', 'Rodar eco');
    set('Frase', 'roda o eco');
    set('Ação 1', 'run_skill');
    set('Skill da ação 1', 'eco');
    set('Projeto da ação 1', root);
    for (const bad of ['diga "oi"', '100%', 'rode !ls']) {
      fireEvent.change(field('Pedido da ação 1'), { target: { value: bad } });
      fireEvent.click(btn('Salvar'));
      expect(screen.getByRole('alert').textContent).toBe(SKILL_ARGS_PROBLEM);
    }
    expect(actions.set).not.toHaveBeenCalled();
  });

  it('a routine whose skill was removed is kept and shown as such (the list and the editor)', () => {
    const r: Routine = { id: 'rodar', name: 'Rodar', enabled: false, trigger: { kind: 'start' }, actions: [{ kind: 'run_skill', skill: 'sumiu', projectId: root }] };
    mountSkills({ routines: [r] }, [skillView('eco')]);
    expect(screen.getByRole('list', { name: 'Rotinas configuradas' }).textContent).toContain('rodar a skill sumiu (skill removida) no projeto app');
    fireEvent.click(btn('Editar: Rodar'));
    expect((field('Skill da ação 1') as HTMLSelectElement).value).toBe('sumiu');
    expect(screen.getByRole('option', { name: 'sumiu (skill removida)' })).toBeTruthy();
  });
});

describe('RoutinesDialog: interval trigger and "Novo monitor" (Lote G)', () => {
  it('the editor offers "a cada N minutos" with the 5 to 1440 field; a value outside it is refused before anything is sent', () => {
    const t = mount();
    fireEvent.click(btn('Nova rotina'));
    set('Nome', 'A cada pouco');
    fireEvent.change(screen.getByLabelText('Gatilho'), { target: { value: 'intervalo' } });
    set('Texto da ação 1', 'oi');
    set('Minutos', '3');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(INVALID_ROUTINE);
    set('Minutos', '30');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenCalledWith(expect.objectContaining({ trigger: { kind: 'intervalo', minutes: 30 } }));
  });

  it('lists an interval routine in words', () => {
    mount({ routines: [{ id: 'iv', name: 'Vigia', enabled: true, trigger: { kind: 'intervalo', minutes: 90 }, actions: [{ kind: 'speak', text: 'x' }], nextRunAt: 5, runs: { day: '2026-12-01', n: 2 } }] });
    expect(screen.getByRole('list', { name: 'Rotinas configuradas' }).textContent).toContain('a cada 90 minutos');
  });

  it('an edit never sends the fields main owns (lastRunAt, nextRunAt, runs)', () => {
    const t = mount({ routines: [{ id: 'iv', name: 'Vigia', enabled: true, trigger: { kind: 'intervalo', minutes: 60 }, actions: [{ kind: 'speak', text: 'x' }], lastRunAt: 1, nextRunAt: 5, runs: { day: '2026-12-01', n: 2 } }] });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ligada: Vigia' }));
    const sent = t.actions.set.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent).not.toHaveProperty('nextRunAt');
    expect(sent).not.toHaveProperty('runs');
    expect(sent).not.toHaveProperty('lastRunAt');
    expect(sent.enabled).toBe(false);
  });

  it('"Novo monitor" asks what to watch, how often and where, and creates ONE enabled interval routine that runs the monitor skill', () => {
    const t = mount();
    fireEvent.click(btn('Criar monitor'));
    expect(screen.getByText('Novo monitor', { selector: 'h3' })).toBeTruthy();
    expect((btn('Criar monitor') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('O que vigiar'), { target: { value: 'Preço da GPU em https://loja.example/gpu' } });
    fireEvent.change(screen.getByLabelText('De quanto em quanto tempo'), { target: { value: '180' } });
    fireEvent.click(btn('Criar monitor'));
    expect(t.actions.set).toHaveBeenCalledTimes(1);
    expect(t.actions.set).toHaveBeenCalledWith({
      id: 'rotina-1',
      name: 'Monitor: Preço da GPU em https://loja.example/gpu',
      enabled: true,
      trigger: { kind: 'intervalo', minutes: 180 },
      actions: [{ kind: 'run_skill', skill: 'monitor', projectId: project.root, args: 'preco-da-gpu-em-https-lo: Preço da GPU em https://loja.example/gpu' }],
    });
  });
});

describe('RoutinesDialog: Modo Jarvis (Parar, what was said, the ready-made button, the four new actions)', () => {
  const jarvis: Routine = { ...JARVIS_ROUTINE, enabled: false };

  it('"Parar" appears next to "rodando" and sends routines_stop, also while the dialog is held for another click', () => {
    const t = mount({ routines: samples, running: 'tres-palmas' });
    expect(screen.getByText(/rodando/).textContent).toContain('Três palmas');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ligada: Bom dia, Jarbas' }));
    expect((screen.getByRole('checkbox', { name: 'Ligada: Bom dia, Jarbas' }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(btn('Parar'));
    expect(t.actions.stop).toHaveBeenCalledTimes(1);
    t.push({ routines: samples });
    expect(screen.queryByRole('button', { name: 'Parar' })).toBeNull();
  });

  it('shows "O que o Jarbas disse" as plain text, one line each; nothing when there is no `said`', () => {
    const t = mount({ routines: samples, said: 'Bom dia, Ana.\n<b>Bitcoin</b> subiu' });
    const log = screen.getByRole('log', { name: 'O que o Jarbas disse' });
    expect(Array.from(log.children).map((c) => c.textContent)).toEqual(['Bom dia, Ana.', '<b>Bitcoin</b> subiu']);
    expect(log.querySelector('b')).toBeNull();
    t.push({ routines: samples });
    expect(screen.queryByRole('log')).toBeNull();
  });

  it('"Modo Jarvis" creates it OFF; the untouched "Três palmas" sample is deleted first (sent in that order)', () => {
    const t = mount();
    fireEvent.click(btn('Criar Modo Jarvis'));
    expect(t.actions.delete).toHaveBeenCalledWith('tres-palmas');
    expect(t.actions.set).toHaveBeenCalledWith({ ...JARVIS_ROUTINE, enabled: false });
    expect(t.actions.delete.mock.invocationCallOrder[0]!).toBeLessThan(t.actions.set.mock.invocationCallOrder[0]!);
  });

  it('with the claps taken by a touched routine it uses the phrase and deletes nothing; the button is gone once modo-jarvis exists', () => {
    const t = mount({ routines: [{ ...samples[1]!, enabled: true }] });
    fireEvent.click(btn('Criar Modo Jarvis'));
    expect(t.actions.delete).not.toHaveBeenCalled();
    expect(t.actions.set).toHaveBeenCalledWith({ ...JARVIS_ROUTINE, enabled: false, trigger: { kind: 'phrase', text: 'modo jarvis' } });
    cleanup();
    mount({ routines: [jarvis] });
    expect(screen.queryByRole('button', { name: 'Criar Modo Jarvis' })).toBeNull();
  });

  it('a full list shows the error and sends nothing', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...samples[0]!, id: `r-${i}`, trigger: { kind: 'daily' as const, hour: 9, minute: i } }));
    const t = mount({ routines: many });
    fireEvent.click(btn('Criar Modo Jarvis'));
    expect(screen.getByRole('alert').textContent).toBe(JARVIS_LIST_FULL);
    expect(t.actions.set).not.toHaveBeenCalled();
  });

  it('lists the four new actions in words', () => {
    mount({ routines: [jarvis] });
    const text = screen.getByRole('list', { name: 'Rotinas configuradas' }).textContent ?? '';
    expect(text).toContain('tocar Back in Black no Spotify por 15 s');
    expect(text).toContain('cumprimentar pelo nome');
    expect(text).toContain('abrir endtimes.live, jornalbitcoin.com.br, gasnow.tools');
    expect(text).toContain('ler notícias e mercado (Jornal Bitcoin, GasNow');
  });

  it('the music editor: a pasted link becomes the track id (the typed text stays), seconds are checked, an invalid link is refused by Salvar', () => {
    const t = mount({ routines: [jarvis] });
    fireEvent.click(btn('Editar: Modo Jarvis'));
    const link = 'https://open.spotify.com/intl-pt/track/4uLU6hMCjMI75M1A2tKUQC?si=abc';
    set('Link do Spotify da ação 1', link);
    expect((field('Link do Spotify da ação 1') as HTMLInputElement).value).toBe(link);
    set('Segundos da ação 1', '20');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenLastCalledWith({ ...jarvis, actions: [{ kind: 'music', track: '4uLU6hMCjMI75M1A2tKUQC', seconds: 20 }, ...jarvis.actions.slice(1)] });
    t.push({ routines: [jarvis] });
    fireEvent.click(btn('Editar: Modo Jarvis'));
    set('Link do Spotify da ação 1', 'https://open.spotify.com/album/4uLU6hMCjMI75M1A2tKUQC');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(MUSIC_LINK_PROBLEM);
    set('Segundos da ação 1', '99');
    set('Link do Spotify da ação 1', '4uLU6hMCjMI75M1A2tKUQC');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(INVALID_ROUTINE);
    expect(t.actions.set).toHaveBeenCalledTimes(1);
  });

  it('the sites editor: one field per site, add/remove up to the limit, https only with a clear message', () => {
    const t = mount({ routines: [jarvis] });
    fireEvent.click(btn('Editar: Modo Jarvis'));
    for (let n = 3; n < ROUTINE_SITES_MAX; n++) fireEvent.click(btn('Adicionar site da ação 3'));
    expect(screen.getAllByLabelText(/^Site \d da ação 3$/)).toHaveLength(ROUTINE_SITES_MAX);
    expect(btn('Adicionar site da ação 3').disabled).toBe(true);
    fireEvent.click(btn('Remover site 5 da ação 3'));
    fireEvent.click(btn('Remover site 4 da ação 3'));
    fireEvent.click(btn('Adicionar site da ação 3'));
    set('Site 4 da ação 3', 'http://inseguro.com/');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(SITES_PROBLEM);
    set('Site 4 da ação 3', ' https://exemplo.com.br/ ');
    fireEvent.click(btn('Salvar'));
    expect((t.actions.set.mock.calls.at(-1)![0] as Routine).actions[2]).toEqual({ kind: 'open_sites', urls: ['https://endtimes.live/', 'https://jornalbitcoin.com.br/', 'https://gasnow.tools/', 'https://exemplo.com.br/'] });
  });

  it('the news editor: a checkbox per source and the item count; none checked is refused', () => {
    const t = mount({ routines: [jarvis] });
    fireEvent.click(btn('Editar: Modo Jarvis'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'GasNow (Bitcoin e medo e ganância) da ação 4' }));
    set('Quantos itens da ação 4', '3');
    fireEvent.click(btn('Salvar'));
    expect((t.actions.set.mock.calls.at(-1)![0] as Routine).actions[3]).toEqual({ kind: 'news', sources: ['jornal_bitcoin'], items: 3 });
    t.push({ routines: [jarvis] });
    fireEvent.click(btn('Editar: Modo Jarvis'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Jornal Bitcoin da ação 4' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'GasNow (Bitcoin e medo e ganância) da ação 4' }));
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(NEWS_SOURCES_PROBLEM);
  });

  it('a new music / sites / news action starts with the defaults of the ready-made routine', () => {
    const t = mount();
    fireEvent.click(btn('Nova rotina'));
    set('Nome', 'Tudo');
    set('Frase', 'tudo junto');
    set('Ação 1', 'music');
    fireEvent.click(btn('Adicionar ação'));
    set('Ação 2', 'news');
    fireEvent.click(btn('Adicionar ação'));
    set('Ação 3', 'greet');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenCalledWith(expect.objectContaining({ actions: [{ kind: 'music', track: '08mG3Y1vljYA6bvDt4Wqkj', seconds: 15 }, { kind: 'news', sources: ['jornal_bitcoin', 'gasnow'], items: 2 }, { kind: 'greet' }] }));
    cleanup();
    mount();
    fireEvent.click(btn('Nova rotina'));
    set('Ação 1', 'open_sites');
    expect((field('Site 1 da ação 1') as HTMLInputElement).value).toBe('');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(SITES_PROBLEM);
  });
});

describe('RoutinesDialog: the editor switch, the created Modo Jarvis and where errors show', () => {
  it('"Ligada" is on for a new routine; turning it off saves it off', () => {
    const t = mount();
    fireEvent.click(btn('Nova rotina'));
    const on = screen.getByRole('checkbox', { name: 'Ligada' }) as HTMLInputElement;
    expect(on.checked).toBe(true);
    fireEvent.click(on);
    set('Frase', 'boa noite jarbas');
    set('Texto da ação 1', 'Oi.');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('"Criar Modo Jarvis" opens the created routine in the editor, still off, once main lists it (not on the delete answer before it)', () => {
    const t = mount();
    fireEvent.click(btn('Criar Modo Jarvis'));
    t.push({ routines: [samples[0]!] });
    expect(screen.queryByRole('heading', { name: 'Editar rotina' })).toBeNull();
    t.push({ routines: [samples[0]!, { ...JARVIS_ROUTINE, enabled: false }] });
    expect(screen.getByRole('heading', { name: 'Editar rotina' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe(JARVIS_CREATED);
    expect((screen.getByRole('checkbox', { name: 'Ligada' }) as HTMLInputElement).checked).toBe(false);
    expect((field('Nome') as HTMLInputElement).value).toBe(JARVIS_ROUTINE.name);
  });

  it('a refusal of a card\'s switch is shown on that card; the editor\'s is in the row of "Salvar"', () => {
    const t = mount();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ligada: Três palmas' }));
    t.refuse();
    expect(within(screen.getAllByRole('listitem')[1]!).getByRole('alert').textContent).toBe(RESTORING_PROBLEM);
    fireEvent.click(btn('Editar: Três palmas'));
    set('Nome', '');
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').parentElement).toBe(btn('Salvar').parentElement);
  });
});

describe('RoutinesDialog: last and next run', () => {
  const when = (ts: number) => new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const items = () => within(screen.getByRole('list', { name: 'Rotinas configuradas' })).getAllByRole('listitem');
  const base = { actions: [{ kind: 'briefing' as const }] };

  it('shows when each routine ran and runs next, or says it has not run and has no time', () => {
    const last = new Date(2030, 0, 2, 8, 5).getTime();
    const next = new Date(2030, 0, 2, 9, 5).getTime();
    mount({
      routines: [
        { ...base, id: 'a', name: 'A', enabled: true, trigger: { kind: 'intervalo', minutes: 60 }, lastRunAt: last, nextRunAt: next },
        { ...base, id: 'b', name: 'B', enabled: true, trigger: { kind: 'claps3' } },
        // switched off: a stored nextRunAt is not a promise
        { ...base, id: 'c', name: 'C', enabled: false, trigger: { kind: 'intervalo', minutes: 60 }, nextRunAt: next },
      ],
    });
    expect(items()[0]!.textContent).toContain(`Última execução: ${when(last)}`);
    expect(items()[0]!.textContent).toContain(`Próxima: ${when(next)}`);
    expect(items()[1]!.textContent).toContain('Última execução: ainda não rodou');
    expect(items()[1]!.textContent).toContain('Próxima: sem horário');
    expect(items()[2]!.textContent).toContain('Próxima: sem horário');
  });

  it('a daily routine shows its next time of day (today if still ahead, else tomorrow)', () => {
    vi.useFakeTimers({ now: new Date(2030, 0, 2, 10, 0) });
    mount({
      routines: [
        { ...base, id: 'a', name: 'A', enabled: true, trigger: { kind: 'daily', hour: 18, minute: 30 } },
        { ...base, id: 'b', name: 'B', enabled: true, trigger: { kind: 'daily', hour: 8, minute: 0 } },
      ],
    });
    expect(items()[0]!.textContent).toContain(`Próxima: ${when(new Date(2030, 0, 2, 18, 30).getTime())}`);
    expect(items()[1]!.textContent).toContain(`Próxima: ${when(new Date(2030, 0, 3, 8, 0).getTime())}`);
  });
});

describe('RoutinesDialog: open_project preset', () => {
  it('offers the New session presets; the default keeps the stored shape, another one is sent and listed', () => {
    const t = mount();
    fireEvent.click(btn('Nova rotina'));
    set('Nome', 'Abrir');
    set('Frase', 'abre o projeto');
    set('Ação 1', 'open_project');
    expect(field('Tipo de sessão da ação 1').value).toBe('claude');
    expect([...(field('Tipo de sessão da ação 1') as HTMLSelectElement).options].map((o) => o.value)).toEqual(PRESETS.map((p) => p.id));
    set('Tipo de sessão da ação 1', 'codex');
    set('Tipo de sessão da ação 1', 'claude');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set.mock.calls[0]![0].actions).toStrictEqual([{ kind: 'open_project', projectId: 'c:\\work\\app' }]);
  });

  it('a chosen preset is saved and named in the list', () => {
    const t = mount();
    fireEvent.click(btn('Nova rotina'));
    set('Nome', 'Abrir');
    set('Frase', 'abre o projeto');
    set('Ação 1', 'open_project');
    set('Tipo de sessão da ação 1', 'codex');
    fireEvent.click(btn('Salvar'));
    const sent = t.actions.set.mock.calls[0]![0] as Routine;
    expect(sent.actions).toStrictEqual([{ kind: 'open_project', projectId: 'c:\\work\\app', preset: 'codex' }]);
    t.push({ routines: [sent] });
    expect(screen.getByText(/abrir sessão do projeto app \(Codex\)/)).toBeTruthy();
  });

  it('the preset list of the protocol is the dialog\'s list (same ids and names)', () => {
    expect(ROUTINE_PRESETS).toEqual(PRESETS.map((p) => p.id));
    for (const p of PRESETS) expect(ROUTINE_PRESET_LABEL[p.id]).toBe(p.label);
  });
});

describe('RoutinesDialog: refused while a backup is being restored', () => {
  it('the editor says so, stays open with what was typed and can be saved again', () => {
    const t = mount();
    fireEvent.click(btn('Editar: Três palmas'));
    set('Nome', 'Palmas novas');
    fireEvent.click(btn('Salvar'));
    t.refuse();
    expect(screen.getByRole('alert').textContent).toBe(RESTORING_PROBLEM);
    expect(field('Nome').value).toBe('Palmas novas');
    expect(btn('Salvar').disabled).toBe(false);
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set).toHaveBeenCalledTimes(2);
  });

  it('"Novo monitor" comes back with what was typed', () => {
    const t = mount();
    fireEvent.click(btn('Criar monitor'));
    set('O que vigiar', 'o preço da placa');
    fireEvent.click(btn('Criar monitor'));
    t.refuse();
    expect(screen.getByRole('alert').textContent).toBe(RESTORING_PROBLEM);
    expect(field('O que vigiar').value).toBe('o preço da placa');
  });

  it('the list says so too (the switch)', () => {
    const t = mount();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ligada: Três palmas' }));
    t.refuse();
    expect(screen.getByRole('alert').textContent).toBe(RESTORING_PROBLEM);
  });
});

describe('ready routines and the music picker', () => {
  const edit = () => {
    const t = mount({ routines: [{ id: 'm', name: 'Música', enabled: false, trigger: { kind: 'start' }, actions: [{ kind: 'music', track: '08mG3Y1vljYA6bvDt4Wqkj', seconds: 10 }] }] });
    fireEvent.click(btn('Editar: Música'));
    return t;
  };
  const saved = (t: ReturnType<typeof mount>) => (t.actions.set.mock.calls.at(-1)![0] as Routine).actions[0];

  it('offers the three, adds one switched off and opens it in the editor once main lists it', () => {
    const t = mount({ routines: [samples[1]!] });
    for (const name of ['Bom dia', 'Boa tarde', 'Boa noite']) expect(btn(`Adicionar: ${name}`)).toBeTruthy();
    fireEvent.click(btn('Adicionar: Boa noite'));
    const sent = t.actions.set.mock.calls[0]![0] as Routine;
    expect(sent).toMatchObject({ id: 'rotina-boa-noite', enabled: false, trigger: { kind: 'phrase', text: 'boa noite' } });
    t.push({ routines: [samples[1]!, sent] });
    expect((field('Nome') as HTMLInputElement).value).toBe('Boa noite');
    expect(screen.getByRole('status').textContent).toContain('criada, desligada');
  });

  it('a phrase the user already has is said on the card; nothing is sent and theirs is untouched', () => {
    const t = mount();
    expect(screen.getByRole('region', { name: 'Rotinas prontas' }).textContent).toContain('A sua rotina “Bom dia, Jarbas” já usa essa frase');
    fireEvent.click(btn('Adicionar: Bom dia'));
    expect(t.actions.set).not.toHaveBeenCalled();
    fireEvent.click(btn('Salvar'));
    expect(screen.getByRole('alert').textContent).toBe(ROUTINE_PROBLEM_LABEL.phrase_duplicate);
    set('Frase', 'meu bom dia');
    fireEvent.click(btn('Salvar'));
    expect(t.actions.set.mock.calls[0]![0]).toMatchObject({ id: 'rotina-bom-dia', trigger: { text: 'meu bom dia' } });
    expect(t.actions.delete).not.toHaveBeenCalled();
  });

  it('one already in the list is edited, never replaced', () => {
    mount({ routines: [{ ...samples[1]!, id: 'rotina-boa-tarde', name: 'Minha tarde', trigger: { kind: 'start' } }] });
    expect(screen.queryByRole('button', { name: 'Adicionar: Boa tarde' })).toBeNull();
    fireEvent.click(btn('Editar a pronta: Boa tarde'));
    expect((field('Nome') as HTMLInputElement).value).toBe('Minha tarde');
  });

  it('picks from the list', () => {
    const t = edit();
    set('Música da lista da ação 1', '4LhxdvP3lfgH3ciOyO1BX1');
    expect(screen.getByText('Música escolhida: Aquarela (Toquinho)')).toBeTruthy();
    fireEvent.click(btn('Salvar'));
    expect(saved(t)).toMatchObject({ track: '4LhxdvP3lfgH3ciOyO1BX1' });
  });

  it('searches by name and keeps the chosen id', async () => {
    const t = edit();
    t.actions.search.mockResolvedValueOnce({ status: 'ok', tracks: [{ track: '5JP9AC0yt5Q2wtWjY9Atv9', title: 'Aquarela', artist: 'Toquinho, Carlinhos Brown' }] });
    set('Nome da música da ação 1', 'aquarela');
    await act(async () => void fireEvent.click(btn('Buscar no Spotify da ação 1')));
    expect(t.actions.search).toHaveBeenCalledWith('aquarela');
    fireEvent.click(btn('Aquarela (Toquinho, Carlinhos Brown)'));
    fireEvent.click(btn('Salvar'));
    expect(saved(t)).toMatchObject({ track: '5JP9AC0yt5Q2wtWjY9Atv9' });
  });

  it('says plainly when Spotify is closed, and the list and the link keep working', async () => {
    const t = edit();
    set('Nome da música da ação 1', 'x');
    await act(async () => void fireEvent.click(btn('Buscar no Spotify da ação 1')));
    expect(screen.getByRole('status').textContent).toContain('O Spotify está fechado');
    set('Link do Spotify da ação 1', 'https://open.spotify.com/intl-pt/track/2UsFMuIbk6vnb12qj571jO?si=1');
    fireEvent.click(btn('Salvar'));
    expect(saved(t)).toMatchObject({ track: '2UsFMuIbk6vnb12qj571jO' });
  });
});
