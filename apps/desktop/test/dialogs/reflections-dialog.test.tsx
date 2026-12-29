// @vitest-environment jsdom
import { DEFAULT_VAULT_SETTINGS, type ReflectionRecord, ReflectionStatus, SkillProposal, Task } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoSavedToasts } from '../../src/renderer/memory/AutoSavedToasts';
import { CODE_TEXT, KIND_LABEL, REFLECTION_NOTE, ReflectionsDialog, STATUS_LABEL } from '../../src/renderer/dialogs/Reflections';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';
import type { VaultActions } from '../../src/renderer/vault/actions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const rec = (id: number, over: Partial<ReflectionRecord> = {}): ReflectionRecord => ({
  id,
  kind: 'tarefa_concluida',
  status: 'ok',
  code: null,
  title: `Reflexão ${id}`,
  summary: `Resumo ${id}`,
  notePath: `Jarbas/reflexoes/nota-${id}.md`,
  madeMemories: 0,
  madePlan: false,
  madeSkill: false,
  inChars: 1000,
  outChars: 400,
  createdAt: Date.UTC(2026, 10, 23, 12, id),
  finishedAt: null,
  ...over,
});
const skill = (id: number, over: Partial<SkillProposal> = {}): SkillProposal => ({
  id,
  status: 'pendente',
  name: `skill-${id}`,
  description: 'Faz algo',
  body: 'Passo 1.\nPasso 2.',
  reason: 'repetiu',
  reflectionId: 1,
  createdAt: 1,
  expiresAt: 2,
  kind: 'nova',
  baseSha: null,
  ...over,
});

function setup(records: ReflectionRecord[], skills: SkillProposal[] = [], over: Record<string, unknown> = {}, extra: Partial<UiState> = {}) {
  const actions = {
    reflections: vi.fn(async () => records),
    skillProposals: vi.fn(async () => skills),
    reflectNow: vi.fn(async () => rec(99, { kind: 'manual' })),
    createTaskFromReflection: vi.fn(async () => ({}) as Task),
    dismissSkill: vi.fn(async () => null),
    settings: vi.fn(async () => DEFAULT_VAULT_SETTINGS),
    set: vi.fn(async (patch: { reflexao: object }) => ({ ...DEFAULT_VAULT_SETTINGS, reflexao: { ...DEFAULT_VAULT_SETTINGS.reflexao, ...patch.reflexao } })),
    ...over,
  } as unknown as VaultActions & Record<string, ReturnType<typeof vi.fn>>;
  let state: UiState = { ...initialState, conn: 'open', ...extra };
  const seen: UiAction[] = [];
  const onClose = vi.fn();
  const dispatch = (a: UiAction) => {
    seen.push(a);
    state = reduce(state, a);
    view.rerender(<ReflectionsDialog state={state} actions={actions} dispatch={dispatch} onClose={onClose} trustedOnly={false} />);
  };
  const view = render(<ReflectionsDialog state={state} actions={actions} dispatch={dispatch} onClose={onClose} trustedOnly={false} />);
  return { actions, seen };
}

describe('ReflectionsDialog', () => {
  it('lists every status with its fixed label, newest first', async () => {
    const statuses = Object.keys(STATUS_LABEL) as ReflectionStatus[];
    setup(statuses.map((s, i) => rec(i + 1, { status: s, code: s === 'ok' ? null : 'intervalo' })));
    await flush();
    const items = screen.getAllByRole('listitem').filter((li) => li.querySelector('button[aria-pressed]'));
    expect(items).toHaveLength(statuses.length);
    expect(items[0]!.textContent).toContain(STATUS_LABEL[statuses.at(-1)!]);
    for (const s of statuses) expect(screen.getAllByText(new RegExp(STATUS_LABEL[s])).length).toBeGreaterThan(0);
    expect(KIND_LABEL.tarefa_concluida).toBe('Tarefa concluída');
  });

  it('shows the warning for a limit and for the unavailable claude, with the fixed wording of the code', async () => {
    setup([rec(1, { status: 'adiada_por_limite', code: 'limite_diario' })]);
    await flush();
    expect(screen.getAllByRole('note')[0]!.textContent).toContain(CODE_TEXT.limite_diario);
    cleanup();
    setup([rec(1, { status: 'indisponivel', code: 'sem_claude' })]);
    await flush();
    expect(screen.getAllByRole('note')[0]!.textContent).toContain(CODE_TEXT.sem_claude);
  });

  it('the detail shows the summary, the note path as text, memories (with a way to the proposals) and the plan button', async () => {
    const t = setup([rec(1, { madeMemories: 2, madePlan: true })]);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: /Reflexão 1/ }));
    const detail = screen.getByRole('region', { name: 'Detalhe da reflexão' });
    expect(detail.textContent).toContain('Resumo 1');
    expect(detail.textContent).toContain('Jarbas/reflexoes/nota-1.md');
    expect(detail.textContent).toContain('2 memórias sugeridas');
    fireEvent.click(screen.getByRole('button', { name: 'Abrir Memórias' }));
    expect(t.seen).toContainEqual({ type: 'ui:open_dialog', kind: 'memories' });
    fireEvent.click(screen.getByRole('button', { name: 'Criar tarefa a partir do plano' }), { detail: 1 });
    await flush();
    expect(t.actions.createTaskFromReflection).toHaveBeenCalledWith(1);
  });

  it('skill proposals are only a count with the way to Skills (the text is read and discarded there)', async () => {
    const t = setup([rec(1)], [skill(5), skill(6, { body: '<script>x</script>' })]);
    await flush();
    const region = screen.getByRole('region', { name: 'Propostas de skill' });
    expect(region.textContent).toContain('2 propostas de skill');
    expect(document.body.textContent).not.toContain('<script>');
    expect(screen.queryByRole('button', { name: /instalar|aprovar|descartar/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir Skills' }));
    expect(t.seen).toContainEqual({ type: 'ui:open_dialog', kind: 'skills' });
    cleanup();
    setup([rec(1)]);
    await flush();
    expect(screen.queryByRole('region', { name: 'Propostas de skill' })).toBeNull();
  });

  it('the reflection settings: switch, daily maximum and model, the numbers under "Avançado"', async () => {
    const t = setup([]);
    await flush();
    expect(screen.getByText('Avançado').closest('details')!.open).toBe(false);
    expect(screen.getByText(REFLECTION_NOTE)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Máximo de reflexões por dia'), { target: { value: '4' } });
    await flush();
    expect(t.actions.set).toHaveBeenCalledWith({ reflexao: { maxPorDia: 4 } });
    fireEvent.change(screen.getByLabelText('Máximo de reflexões por dia'), { target: { value: '99' } }); // out of range: ignored
    await flush();
    expect(t.actions.set).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('Modelo'), { target: { value: 'sonnet' } });
    await flush();
    expect(t.actions.set).toHaveBeenLastCalledWith({ reflexao: { modelo: 'sonnet' } });
    fireEvent.click(screen.getByRole('switch', { name: /Refletir depois/ }));
    await flush();
    expect(t.actions.set).toHaveBeenLastCalledWith({ reflexao: { ligada: false } });
    // off: "Refletir agora" says how to use it instead of failing
    expect(screen.getByText('Ligue a reflexão acima para pedir uma agora.')).toBeTruthy();
    expect((screen.getByLabelText('Tarefa') as HTMLSelectElement).disabled).toBe(true);
  });

  it('says it is running while it runs, then announces the result', async () => {
    let done: (r: ReflectionRecord) => void = () => {};
    const tasks = [{ id: 12, title: 'Publicar', archivedAt: null }] as unknown as Task[];
    setup([], [], { reflectNow: vi.fn(() => new Promise<ReflectionRecord>((r) => (done = r))) }, { tasks });
    await flush();
    fireEvent.change(screen.getByLabelText('Tarefa'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refletir sobre a tarefa' }), { detail: 1 });
    expect(screen.getByRole('status').textContent).toBe('Refletindo… pode levar até 90 s.');
    await act(async () => done(rec(99)));
    await flush();
    expect(screen.getByRole('status').textContent).toBe('Reflexão pronta.');
  });

  it('"Refletir agora" sends the chosen source and selects the new record; a refusal is shown', async () => {
    const tasks = [{ id: 12, title: 'Publicar', archivedAt: null }] as unknown as Task[];
    const sessions = { s1: { id: 's1', title: 'Sessão A', status: 'stopped', role: 'worker' } } as unknown as UiState['sessions'];
    const t = setup([], [], {}, { tasks, sessions });
    await flush();
    fireEvent.change(screen.getByLabelText('Tarefa'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refletir sobre a tarefa' }), { detail: 1 });
    await flush();
    expect(t.actions.reflectNow).toHaveBeenCalledWith({ kind: 'task', id: 12 });
    fireEvent.change(screen.getByLabelText('Sessão'), { target: { value: 's1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refletir sobre a sessão' }), { detail: 1 });
    await flush();
    expect(t.actions.reflectNow).toHaveBeenLastCalledWith({ kind: 'session', id: 's1' });
    cleanup();
    const bad = setup([], [], { reflectNow: vi.fn(async () => { throw new Error('a reflexão está desligada nas configurações do vault'); }) }, { tasks });
    await flush();
    fireEvent.change(screen.getByLabelText('Tarefa'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refletir sobre a tarefa' }), { detail: 1 });
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('desligada');
    expect(bad.actions.reflectNow).toHaveBeenCalled();
  });

  it('text a model wrote is escaped: markup and links are never activated', async () => {
    setup([rec(1, { title: '<img src=x onerror=alert(1)>', summary: '[[nota]] ![](http://evil.example/p.png) <b>x</b>' })]);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: /img src/ }));
    const detail = screen.getByRole('region', { name: 'Detalhe da reflexão' });
    expect(detail.querySelector('img, b, a')).toBeNull();
    expect(detail.textContent).toContain('<b>x</b>');
    expect(document.querySelector('img')).toBeNull();
  });

  it('an unknown reason code is shown as a code, never as a free text', async () => {
    setup([rec(1, { status: 'falhou', code: 'algo_novo' })]);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: /Reflexão 1/ }));
    expect(screen.getByRole('region', { name: 'Detalhe da reflexão' }).textContent).toContain('código algo_novo');
  });
});

describe('AutoSavedToasts: a skill the Jarbas made', () => {
  it('says what was created, and Desfazer undoes the SKILL (its name goes to the handler, not a proposal)', async () => {
    const onUndo = vi.fn(async () => null);
    const onDone = vi.fn();
    const item = { proposalId: -1000, texts: ['Criei a skill publicar-landing'], skill: 'publicar-landing', at: 1000 };
    render(<AutoSavedToasts items={[item]} onUndo={onUndo} onDone={onDone} clock={() => 2000} trustedOnly={false} />);
    expect(screen.getByRole('status').textContent).toContain('Criei a skill publicar-landing');
    expect(screen.getByRole('status').textContent).not.toContain('Guardei');
    fireEvent.click(screen.getByRole('button', { name: 'Desfazer' }), { detail: 1 });
    await act(async () => {});
    expect(onUndo).toHaveBeenCalledWith(-1000, 'publicar-landing');
    expect(onDone).toHaveBeenCalledWith(-1000);
  });
});

describe('AutoSavedToasts', () => {
  const item = { proposalId: 7, texts: ['Prefere respostas curtas.', '<b>x</b>'], at: 1000 };

  it('shows "Guardei: …" as text for 30 s and "Desfazer" undoes the proposal on a real click, then the toast leaves', async () => {
    const onUndo = vi.fn(async () => null);
    const onDone = vi.fn();
    render(<AutoSavedToasts items={[item]} onUndo={onUndo} onDone={onDone} clock={() => 10_000} trustedOnly={false} />);
    const toast = screen.getByRole('status');
    expect(toast.textContent).toContain('Guardei: Prefere respostas curtas. · <b>x</b>');
    expect(toast.querySelector('b')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Desfazer' }), { detail: 0 });
    await flush();
    expect(onUndo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Desfazer' }), { detail: 1 });
    await flush();
    expect(onUndo).toHaveBeenCalledWith(7);
    expect(onDone).toHaveBeenCalledWith(7);
  });

  it('gone after 30 seconds; a refused undo shows the daemon wording and keeps the toast', async () => {
    const { container } = render(<AutoSavedToasts items={[item]} onUndo={async () => null} onDone={() => {}} clock={() => 1000 + 30_000} trustedOnly={false} />);
    expect(container.textContent).toBe('');
    cleanup();
    const onUndo = vi.fn(async () => {
      throw new Error('já foi alterada: apague ou edite em Memórias');
    });
    const onDone = vi.fn();
    render(<AutoSavedToasts items={[item]} onUndo={onUndo} onDone={onDone} clock={() => 2000} trustedOnly={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Desfazer' }), { detail: 1 });
    await flush();
    expect(screen.getByRole('status').textContent).toContain('já foi alterada');
    expect(onDone).not.toHaveBeenCalled();
  });
});
