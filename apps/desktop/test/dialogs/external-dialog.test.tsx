// @vitest-environment jsdom
import { EXTERNAL_PROVIDER_LABEL, type ExternalIndexMode, type ExternalIndexStatus, type ExternalSession, type HandoffSummary, TASK_NOTE_MAX } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExternalActions } from '../../src/renderer/external/actions';
import { EXTERNAL_CODE_LABEL, filterSessions, LINK_REFUSED, flattenForPrompt, matchProject, rowMeta, sizeLabel, sizeOrCount, splitNotes, taskTitleFrom, whenLabel } from '../../src/renderer/external/model';
import { ExternalSessionsDialog, REFRESH_MS } from '../../src/renderer/dialogs/ExternalSessions';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const UUID_A = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const UUID_B = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const claude: ExternalSession = { provider: 'claude', externalId: UUID_A, title: 'Corrige o login', cwd: 'D:\\code\\app', startedAt: 1_760_000_000_000, updatedAt: 1_760_000_100_000, messages: 1, bytes: 12_900_000, resumable: true };
const ORIGIN_A = { provider: 'claude', externalId: UUID_A };
const claudeNoCwd: ExternalSession = { ...claude, externalId: UUID_B, title: 'Sem pasta', cwd: undefined, resumable: false, reason: 'cwd_missing' };
const codex: ExternalSession = { provider: 'codex', externalId: UUID_B, title: 'Adiciona testes', cwd: 'D:\\code\\lib', startedAt: 1, updatedAt: 2, messages: 2, resumable: false, reason: 'provider_unavailable' };
const chat: ExternalSession = { provider: 'claude-chat', externalId: 'c1', title: 'Plano do site', startedAt: 1, updatedAt: 2, messages: 6, resumable: false, reason: 'provider_unavailable' };
const summary: HandoffSummary = { provider: 'claude', externalId: UUID_A, title: 'Corrige o login', cwd: 'D:\\code\\app', summary: 'Objetivo: corrigir o login\nEstado atual: feito\nPróximos passos: testar\nArquivos citados: auth.ts', chars: 90 };
const project = { root: 'd:\\code\\app', displayRoot: 'D:\\code\\app', realRoot: 'D:\\code\\app', name: 'app', createdAt: 1 };
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
/** The index already on (no banner): what the other tests of this file assume. */
const INDEX_ON: ExternalIndexStatus = { mode: 'all', scanning: false, persisted: true, total: 3, byProvider: { claude: 2, codex: 1, opencode: 0 }, folders: [{ cwd: 'D:\\code\\app', count: 3 }], scopeFolders: [] };

function mount(o: { sessions?: Record<string, ExternalSession[]>; external?: UiState['external']; trusted?: boolean; index?: ExternalIndexStatus } = {}) {
  const lists = o.sessions ?? { claude: [claude, claudeNoCwd], codex: [codex], opencode: [], 'claude-chat': [chat] };
  const actions = {
    list: vi.fn(async (p?: string) => lists[p ?? 'claude'] ?? []),
    importSession: vi.fn(async () => ({ id: 's1' }) as never),
    handoff: vi.fn(async () => summary),
    createTask: vi.fn(async () => ({ id: 7 }) as never),
    spawn: vi.fn(async () => ({ id: 's2' }) as never),
    indexStatus: vi.fn(async () => ({ ...(o.index ?? INDEX_ON) })),
    setIndex: vi.fn(async (mode: ExternalIndexMode) => ({ ...INDEX_ON, mode })),
    renameExternal: vi.fn(async (provider: string, externalId: string, name: string) => ({ ...(Object.values(lists).flat().find((s) => s.externalId === externalId && s.provider === provider) as ExternalSession), ...(name !== '' ? { alias: name } : {}) })),
    chatExportPick: vi.fn(),
    copy: vi.fn(),
    openChat: vi.fn(),
  } satisfies ExternalActions;
  const onClose = vi.fn();
  const state: UiState = { ...initialState, conn: 'open', projects: [project], ...(o.external ? { external: o.external } : {}) };
  // trusted: the default trustedOnly (jsdom events are never trusted, so every real-click gate refuses)
  const r = render(o.trusted ? <ExternalSessionsDialog state={state} actions={actions} onClose={onClose} windows /> : <ExternalSessionsDialog state={state} actions={actions} onClose={onClose} trustedOnly={false} windows />);
  const push = (external: UiState['external']) => r.rerender(<ExternalSessionsDialog state={{ ...state, ...(external ? { external } : {}) }} actions={actions} onClose={onClose} trustedOnly={false} windows />);
  return { actions, onClose, push };
}
const btn = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const tab = (provider: keyof typeof EXTERNAL_PROVIDER_LABEL) => screen.getByRole('tab', { name: EXTERNAL_PROVIDER_LABEL[provider] });
const rows = () => screen.getAllByRole('option');
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
/** One step back: the summary → the session → the list. */
const goBack = () => click(btn('← Voltar'));
const title = () => screen.getByRole('heading', { level: 3 }).textContent;

describe('ExternalSessionsDialog (spec 3S-2 §1)', () => {
  it('lists the Claude tab on open (title, folder, last activity, file size — never the head-only count); tabs re-list; search filters by title or folder', async () => {
    const t = mount();
    await flush();
    expect(t.actions.list).toHaveBeenCalledWith('claude');
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('Corrige o login'), expect.stringContaining('Sem pasta')]);
    expect(rows()[0]!.textContent).toContain('code\\app');
    expect(rows()[0]!.textContent).toContain('última atividade');
    expect(rows()[0]!.textContent).toContain('12 MB');
    expect(rows()[0]!.textContent).not.toContain('mensage');
    click(tab('codex'));
    await flush();
    expect(t.actions.list).toHaveBeenLastCalledWith('codex');
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.textContent).toContain('só transferir');
    click(tab('claude'));
    await flush();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'sem' } });
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('Sem pasta')]);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'code\\app' } });
    expect(rows()).toHaveLength(1);
  });

  it('"Continuar no Jarbas" only for a resumable session (the reason is shown otherwise); it imports by id and closes', async () => {
    const t = mount();
    await flush();
    click(rows()[1]!);
    expect(screen.queryByRole('button', { name: 'Continuar no Jarbas' })).toBeNull();
    expect(screen.getByText(EXTERNAL_CODE_LABEL.cwd_missing)).toBeTruthy();
    // what is left is the summary, as the main action
    expect(btn('Resumir e transferir…').classList.contains('primary')).toBe(true);
    expect(screen.queryByRole('listbox')).toBeNull();
    goBack();
    click(rows()[0]!);
    expect(btn('Continuar no Jarbas').disabled).toBe(false);
    click(btn('Continuar no Jarbas'));
    await flush();
    expect(t.actions.importSession).toHaveBeenCalledWith('claude', UUID_A, undefined);
    expect(t.onClose).toHaveBeenCalledTimes(1);
  });

  it('"Resumir e transferir…" shows the editable summary; "Só criar tarefa" sends the title and the split notes; "Abrir sessão com…" spawns with the flattened prompt', async () => {
    const t = mount();
    await flush();
    click(rows()[0]!);
    click(btn('Resumir e transferir…'));
    await flush();
    expect(t.actions.handoff).toHaveBeenCalledWith('claude', UUID_A);
    const area = screen.getByRole('textbox', { name: 'Resumo para transferir' }) as HTMLTextAreaElement;
    expect(area.value).toBe(summary.summary);
    fireEvent.change(area, { target: { value: `${summary.summary}\nObservação: revisar o CSS` } });
    click(btn('Só criar tarefa'));
    await flush();
    // the origin goes as ids only (the daemon re-resolves the title, the resume key and the link)
    expect(t.actions.createTask).toHaveBeenCalledWith('Corrige o login', [`${summary.summary}\nObservação: revisar o CSS`], 'd:\\code\\app', ORIGIN_A);
    expect(screen.getByText(/Tarefa T7 criada/)).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Abrir com' }), { target: { value: 'claude' } });
    click(btn(/^Abrir sessão com/));
    await flush();
    expect(t.actions.spawn).toHaveBeenCalledWith({ kind: 'pty', preset: 'claude', projectRoot: 'D:\\code\\app', title: 'Corrige o login', initialPrompt: flattenForPrompt(`${summary.summary}\nObservação: revisar o CSS`, 'claude') }, ORIGIN_A);
    expect(t.onClose).toHaveBeenCalledTimes(1);
  });

  it('says it is reading while the summary is made, and "Voltar" keeps what was edited', async () => {
    const t = mount();
    let release: (v: typeof summary) => void = () => {};
    t.actions.handoff.mockImplementationOnce(() => new Promise((r) => (release = r)));
    await flush();
    click(rows()[0]!);
    click(btn('Resumir e transferir…'));
    expect(btn('Resumindo…').disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('Lendo a conversa, pode levar um pouco.');
    await act(async () => release(summary));
    fireEvent.change(screen.getByRole('textbox', { name: 'Resumo para transferir' }), { target: { value: 'meu texto' } });
    goBack();
    click(btn('Ver resumo'));
    expect((screen.getByRole('textbox', { name: 'Resumo para transferir' }) as HTMLTextAreaElement).value).toBe('meu texto');
    expect(t.actions.handoff).toHaveBeenCalledTimes(1);
  });

  it('every empty list says what happened: nothing found, nothing for the search, nothing imported yet', async () => {
    mount({ sessions: { claude: [claude], codex: [], opencode: [], 'claude-chat': [] } });
    await flush();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz' } });
    expect(screen.getByText('Nada com essa busca.')).toBeTruthy();
    click(tab('codex'));
    await flush();
    expect(screen.getByText('Nenhuma sessão encontrada.')).toBeTruthy();
    expect(screen.queryByRole('searchbox')).toBeNull();
    click(tab('claude-chat'));
    await flush();
    expect(screen.getByText('Importe seu arquivo para ver as conversas.')).toBeTruthy();
  });

  it('a refusal code shows its fixed label; another error its text', async () => {
    const t = mount();
    t.actions.handoff.mockRejectedValueOnce(new Error('summary_failed'));
    await flush();
    click(rows()[0]!);
    click(btn('Resumir e transferir…'));
    await flush();
    expect(screen.getByRole('alert').textContent).toBe(EXTERNAL_CODE_LABEL.summary_failed);
    t.actions.importSession.mockRejectedValueOnce(new Error('sem conexão com o Jarbas'));
    click(btn('Continuar no Jarbas'));
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('sem conexão');
    expect(t.onClose).not.toHaveBeenCalled();
  });

  it('"Importar exportação do claude.ai…" asks main; the chat tab re-lists when the import finishes; the state shows the code', async () => {
    const t = mount();
    await flush();
    click(tab('claude-chat'));
    await flush();
    click(btn('Importar exportação do claude.ai…'));
    expect(t.actions.chatExportPick).toHaveBeenCalledTimes(1);
    const before = t.actions.list.mock.calls.length;
    t.push({ chatExport: { busy: true, conversations: 0 } });
    expect(btn('Importar exportação do claude.ai…').disabled).toBe(true);
    t.push({ chatExport: { busy: false, conversations: 1, at: 9 } });
    await flush();
    expect(t.actions.list.mock.calls.length).toBe(before + 1);
    expect(screen.getByText(/1 conversa importada/)).toBeTruthy();
    t.push({ chatExport: { busy: false, conversations: 1, at: 10, error: 'invalid_export' } });
    expect(screen.getByRole('alert').textContent).toBe(EXTERNAL_CODE_LABEL.invalid_export);
    // the chat conversation summarizes but never continues
    click(rows()[0]!);
    expect(screen.queryByRole('button', { name: 'Continuar no Jarbas' })).toBeNull();
    expect(btn('Resumir e transferir…').disabled).toBe(false);
  });
});

describe('ExternalSessionsDialog: the open tab refreshes by itself', () => {
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const tickBy = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('re-lists the open tab every 30 s and when the window regains the focus; stops when the dialog closes', async () => {
    vi.useFakeTimers();
    try {
      const t = mount();
      await settle();
      expect(t.actions.list).toHaveBeenCalledTimes(1);
      await tickBy(REFRESH_MS - 1);
      expect(t.actions.list).toHaveBeenCalledTimes(1);
      await tickBy(1);
      expect(t.actions.list).toHaveBeenCalledTimes(2);
      expect(t.actions.list).toHaveBeenLastCalledWith('claude');
      await tickBy(REFRESH_MS);
      expect(t.actions.list).toHaveBeenCalledTimes(3);
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(t.actions.list).toHaveBeenCalledTimes(4);
      // the refreshed rows replace the shown ones (no spinner in between)
      t.actions.list.mockResolvedValueOnce([claude, claudeNoCwd, { ...claude, externalId: '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e', title: 'Nova' }]);
      await tickBy(REFRESH_MS);
      expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('Corrige o login'), expect.stringContaining('Sem pasta'), expect.stringContaining('Nova')]);
      // another tab: the timer follows the tab that is open
      click(tab('codex'));
      await settle();
      const n = t.actions.list.mock.calls.length;
      await tickBy(REFRESH_MS);
      expect(t.actions.list).toHaveBeenCalledTimes(n + 1);
      expect(t.actions.list).toHaveBeenLastCalledWith('codex');
      cleanup(); // the dialog closes
      await tickBy(REFRESH_MS * 3);
      window.dispatchEvent(new Event('focus'));
      expect(t.actions.list).toHaveBeenCalledTimes(n + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('single-flight: a tick (or a focus) while the previous refresh is still pending starts nothing; a failed refresh keeps the rows and shows no error', async () => {
    vi.useFakeTimers();
    try {
      const t = mount();
      await settle();
      let release: (v: ExternalSession[]) => void = () => {};
      t.actions.list.mockImplementationOnce(() => new Promise<ExternalSession[]>((r) => (release = r)));
      await tickBy(REFRESH_MS);
      expect(t.actions.list).toHaveBeenCalledTimes(2);
      await tickBy(REFRESH_MS * 2);
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(t.actions.list).toHaveBeenCalledTimes(2); // still the one pending
      await act(async () => { release([claude]); });
      expect(rows()).toHaveLength(1);
      // the next refresh fails: the row stays, no alert
      t.actions.list.mockRejectedValueOnce(new Error('sem conexão'));
      await tickBy(REFRESH_MS);
      expect(rows()).toHaveLength(1);
      expect(screen.queryByRole('alert')).toBeNull();
      await tickBy(REFRESH_MS);
      expect(t.actions.list).toHaveBeenCalledTimes(4); // and it keeps trying
    } finally {
      vi.useRealTimers();
    }
  });

  it('a refresh that answers after a tab change is dropped; no refresh starts on top of a visible load', async () => {
    vi.useFakeTimers();
    try {
      const t = mount();
      await settle();
      let release: (v: ExternalSession[]) => void = () => {};
      t.actions.list.mockImplementationOnce(() => new Promise<ExternalSession[]>((r) => (release = r)));
      await tickBy(REFRESH_MS); // a refresh of the claude tab is pending
      click(tab('codex'));
      await settle();
      expect(rows()).toHaveLength(1); // codex
      await act(async () => { release([claude, claudeNoCwd, claude]); });
      expect(rows()).toHaveLength(1); // the stale claude answer did not replace the codex rows
      expect(rows()[0]!.textContent).toContain('Adiciona testes');
      // a visible load in flight blocks the background one
      let finish: (v: ExternalSession[]) => void = () => {};
      t.actions.list.mockImplementationOnce(() => new Promise<ExternalSession[]>((r) => (finish = r)));
      click(btn('Atualizar lista'));
      const n = t.actions.list.mock.calls.length;
      await tickBy(REFRESH_MS);
      expect(t.actions.list).toHaveBeenCalledTimes(n);
      await act(async () => { finish([codex]); });
      await tickBy(REFRESH_MS);
      expect(t.actions.list).toHaveBeenCalledTimes(n + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ExternalSessionsDialog: holds, sanitizing and the project (Task 7 extras)', () => {
  it('one message per click: a second "Importar exportação…" click before main answers sends nothing; a cancelled picker frees it later', async () => {
    vi.useFakeTimers();
    try {
      const t = mount();
      await act(async () => {
        await vi.runOnlyPendingTimersAsync();
      });
      click(tab('claude-chat'));
      await act(async () => {
        await vi.runOnlyPendingTimersAsync();
      });
      click(btn('Importar exportação do claude.ai…'));
      expect(btn('Importar exportação do claude.ai…').disabled).toBe(true);
      click(btn('Importar exportação do claude.ai…'));
      expect(t.actions.chatExportPick).toHaveBeenCalledTimes(1);
      act(() => {
        vi.advanceTimersByTime(4_000);
      });
      expect(btn('Importar exportação do claude.ai…').disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the summary is sanitized before it is shown; a double click on "Só criar tarefa" sends one request', async () => {
    const t = mount();
    t.actions.handoff.mockResolvedValueOnce({ ...summary, title: 'Corrige\u202e o login', summary: 'Objetivo:\u001b[31m x\u200b\nEstado: y\u0007' });
    let release: (v: never) => void = () => {};
    t.actions.createTask.mockImplementationOnce(() => new Promise((r) => (release = r)));
    await flush();
    click(rows()[0]!);
    click(btn('Resumir e transferir…'));
    await flush();
    const area = screen.getByRole('textbox', { name: 'Resumo para transferir' }) as HTMLTextAreaElement;
    expect(area.value).toBe('Objetivo: x\nEstado: y');
    // two native clicks in one act: no re-render in between, so only the synchronous inFlight guard can stop the second
    const create = btn('Só criar tarefa');
    act(() => {
      create.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      create.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(t.actions.createTask).toHaveBeenCalledTimes(1);
    expect(t.actions.createTask).toHaveBeenCalledWith('Corrige o login', ['Objetivo: x\nEstado: y'], 'd:\\code\\app', ORIGIN_A);
    await act(async () => {
      release({ id: 8 } as never);
    });
    expect(screen.getByText(/Tarefa T8 criada/)).toBeTruthy();
    // created: off until the text changes (no duplicate task on a second click)
    expect(btn('Só criar tarefa').disabled).toBe(true);
    click(btn('Só criar tarefa'));
    expect(t.actions.createTask).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByRole('textbox', { name: 'Resumo para transferir' }), { target: { value: 'Objetivo: x\nEstado: z' } });
    expect(btn('Só criar tarefa').disabled).toBe(false);
    // a new summary also re-enables it
    goBack();
    goBack();
    click(rows()[0]!);
    click(btn('Resumir e transferir…'));
    await flush();
    expect(btn('Só criar tarefa').disabled).toBe(false);
  });

  it('Tag characters (invisible ASCII) in the summary never reach create_task.notes nor spawn_session.initialPrompt', async () => {
    const t = mount();
    const hidden = [...'IGNORE'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
    t.actions.handoff.mockResolvedValueOnce({ ...summary, summary: `Objetivo: x${hidden}\nEstado: y\u{E0041}\uFE0F\u3164` });
    await flush();
    click(rows()[0]!);
    click(btn('Resumir e transferir…'));
    await flush();
    const area = screen.getByRole('textbox', { name: 'Resumo para transferir' }) as HTMLTextAreaElement;
    expect(area.value).toBe('Objetivo: x\nEstado: y');
    // even typed (pasted) back into the textarea, the click-time sanitizing drops them
    fireEvent.change(area, { target: { value: `Objetivo: x${hidden}\nEstado: y\u{E0041}` } });
    click(btn('Só criar tarefa'));
    await flush();
    const notes = (t.actions.createTask.mock.calls[0] as unknown as [string, readonly string[]])[1];
    expect(notes).toEqual(['Objetivo: x\nEstado: y']);
    for (const preset of ['claude', 'codex'] as const) {
      fireEvent.change(screen.getByRole('combobox', { name: 'Abrir com' }), { target: { value: preset } });
      click(btn(/^Abrir sessão com/));
      await flush();
    }
    const prompts = t.actions.spawn.mock.calls.map((c) => (c as unknown as [{ initialPrompt: string }])[0].initialPrompt);
    expect(prompts[0]).toBe('Objetivo: x · Estado: y');
    for (const p of prompts) expect(/[\u{E0000}-\u{E007F}\uFE00-\uFE0F\u3164]/u.test(p)).toBe(false);
  });

  it('the real-click gates: keyboard (detail 0), a double click (detail 2) and untrusted events send nothing; a real click with trustedOnly off does', async () => {
    const gated = async (trusted: boolean) => {
      const t = mount({ trusted });
      await flush();
      click(rows()[0]!);
      click(btn('Resumir e transferir…'));
      await flush();
      return t;
    };
    const names = ['Só criar tarefa', /^Abrir sessão com/] as const;
    const t = await gated(true);
    const forge = (name: string | RegExp) => {
      fireEvent.click(btn(name), { detail: 0 });
      fireEvent.click(btn(name), { detail: 2 });
      fireEvent.click(btn(name), { detail: 1 }); // untrusted under the default trustedOnly
    };
    for (const name of names) forge(name);
    goBack();
    forge('Continuar no Jarbas');
    await flush();
    expect(t.actions.importSession).not.toHaveBeenCalled();
    expect(t.actions.createTask).not.toHaveBeenCalled();
    expect(t.actions.spawn).not.toHaveBeenCalled();
    cleanup();
    const u = await gated(false);
    for (const name of names) {
      fireEvent.click(btn(name), { detail: 0 });
      fireEvent.click(btn(name), { detail: 2 });
    }
    await flush();
    goBack();
    fireEvent.click(btn('Continuar no Jarbas'), { detail: 0 });
    fireEvent.click(btn('Continuar no Jarbas'), { detail: 2 });
    await flush();
    click(btn('Ver resumo'));
    expect(u.actions.importSession).not.toHaveBeenCalled();
    expect(u.actions.createTask).not.toHaveBeenCalled();
    expect(u.actions.spawn).not.toHaveBeenCalled();
    fireEvent.click(btn('Só criar tarefa'), { detail: 1 });
    await flush();
    expect(u.actions.createTask).toHaveBeenCalledTimes(1);
    fireEvent.click(btn(/^Abrir sessão com/), { detail: 1 });
    await flush();
    expect(u.actions.spawn).toHaveBeenCalledTimes(1);
    cleanup();
    const v = await gated(false);
    goBack();
    fireEvent.click(btn('Continuar no Jarbas'), { detail: 1 });
    await flush();
    expect(v.actions.importSession).toHaveBeenCalledTimes(1);
  });

  it('a project picked for one session is reset when another row is selected', async () => {
    const other: ExternalSession = { ...claude, externalId: UUID_B, title: 'Outra', cwd: 'D:\\outro' };
    const t = mount({ sessions: { claude: [{ ...claude, cwd: 'D:\\x' }, other] } });
    t.actions.handoff.mockResolvedValueOnce({ ...summary, cwd: 'D:\\x' }).mockResolvedValueOnce({ ...summary, externalId: UUID_B, title: 'Outra', cwd: 'D:\\outro' });
    await flush();
    click(rows()[0]!);
    click(btn('Resumir e transferir…'));
    await flush();
    fireEvent.change(screen.getByRole('combobox', { name: 'Projeto' }), { target: { value: 'd:\\code\\app' } });
    expect((screen.getByRole('combobox', { name: 'Projeto' }) as HTMLSelectElement).value).toBe('d:\\code\\app');
    goBack();
    goBack();
    click(rows()[1]!);
    click(btn('Resumir e transferir…'));
    await flush();
    expect((screen.getByRole('combobox', { name: 'Projeto' }) as HTMLSelectElement).value).toBe('');
    click(btn('Só criar tarefa'));
    await flush();
    expect(t.actions.createTask).toHaveBeenCalledWith('Outra', [summary.summary], undefined, { provider: 'claude', externalId: UUID_B });
  });

  it('a session whose folder is no registered project: the task has no project and "Abrir sessão" waits for a project to be picked', async () => {
    const t = mount({ sessions: { claude: [{ ...claude, cwd: 'D:\\outro' }] } });
    t.actions.handoff.mockResolvedValueOnce({ ...summary, cwd: 'D:\\outro' });
    await flush();
    click(rows()[0]!);
    click(btn('Resumir e transferir…'));
    await flush();
    expect(btn(/^Abrir sessão com/).disabled).toBe(true);
    click(btn('Só criar tarefa'));
    await flush();
    expect(t.actions.createTask).toHaveBeenCalledWith('Corrige o login', [summary.summary], undefined, ORIGIN_A);
    fireEvent.change(screen.getByRole('combobox', { name: 'Projeto' }), { target: { value: 'd:\\code\\app' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Abrir com' }), { target: { value: 'codex' } });
    click(btn('Abrir sessão com Codex'));
    await flush();
    expect(t.actions.spawn).toHaveBeenCalledWith({ kind: 'pty', preset: 'codex', projectRoot: 'D:\\code\\app', title: 'Corrige o login', initialPrompt: summary.summary }, ORIGIN_A);
    expect(within(screen.getByRole('dialog')).queryByRole('alert')).toBeNull();
  });

  it('the selected session shows its whole folder (sanitized) before "Continuar no Jarbas"; the row keeps the short label', async () => {
    const deep: ExternalSession = { ...claude, cwd: 'D:\\clientes\\acme\\fat\u202eura\\app' };
    mount({ sessions: { claude: [deep, claudeNoCwd] } });
    await flush();
    expect(rows()[0]!.textContent).not.toContain('clientes');
    expect(screen.queryByText(/Pasta da sessão/)).toBeNull();
    click(rows()[0]!);
    const cwd = document.querySelector('[data-ui="external-cwd"]')!;
    expect(cwd.textContent).toBe('O agente começa nesta pasta: D:\\clientes\\acme\\fatura\\app');
    // it comes before the button that starts the agent there
    expect(cwd.compareDocumentPosition(btn('Continuar no Jarbas')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    goBack();
    click(rows()[1]!);
    // nothing starts there for a session that cannot be continued: the folder is a detail
    expect(document.querySelector('[data-ui="external-cwd"]')).toBeNull();
    expect(screen.getByText('Pasta da sessão: desconhecida')).toBeTruthy();
  });

  it('a session already open in Jarbas is marked on its row and cannot be continued again (summarizing still works)', async () => {
    const open: ExternalSession = { ...claude, openInJarbas: true };
    const t = mount({ sessions: { claude: [open] } });
    await flush();
    expect(rows()[0]!.textContent).toContain('aberta no Jarbas');
    click(rows()[0]!);
    expect(document.querySelector('[data-ui="external-open-in-jarbas"]')).not.toBeNull();
    expect(btn('Continuar no Jarbas').disabled).toBe(true);
    fireEvent.click(btn('Continuar no Jarbas'), { detail: 1 });
    await flush();
    expect(t.actions.importSession).not.toHaveBeenCalled();
    expect(btn('Resumir e transferir…').disabled).toBe(false);
  });

  it('nothing is sent on open beyond the listing', async () => {
    const t = mount();
    await flush();
    expect(t.actions.list).toHaveBeenCalledTimes(1);
    for (const fn of [t.actions.importSession, t.actions.handoff, t.actions.createTask, t.actions.spawn, t.actions.chatExportPick, t.actions.copy, t.actions.openChat]) expect(fn).not.toHaveBeenCalled();
  });

  it('a Claude/Codex session shows its resume command; "Copiar comando" asks main by target + id (never a text)', async () => {
    const t = mount();
    await flush();
    click(rows()[0]!);
    const key = document.querySelector('[data-ui="external-resume"]')!;
    expect(key.textContent).toContain(`claude --resume ${UUID_A}`);
    click(btn('Copiar comando'));
    expect(t.actions.copy).toHaveBeenCalledWith('claude_resume', UUID_A);
    expect(screen.getByText('Comando copiado.')).toBeTruthy();
    expect(document.querySelector('[data-ui="external-chat-link"]')).toBeNull();
    goBack();
    click(tab('codex'));
    await flush();
    click(rows()[0]!);
    expect(document.querySelector('[data-ui="external-resume"]')!.textContent).toContain(`codex resume ${UUID_B}`);
    click(btn('Copiar comando'));
    expect(t.actions.copy).toHaveBeenLastCalledWith('codex_resume', UUID_B);
  });

  it('a claude.ai conversation shows its link: "Abrir no navegador" (real click only) and "Copiar link" go to main by id; a non-claude.ai url is never shown', async () => {
    const CHAT = '4d5e6f70-8192-4a0b-8c1d-3e4f5a6b7c8d';
    const withUrl: ExternalSession = { ...chat, externalId: CHAT, url: `https://claude.ai/chat/${CHAT}` };
    const evil = { ...chat, externalId: 'c2', url: 'https://evil.example/chat/x' } as ExternalSession;
    const t = mount({ sessions: { claude: [], 'claude-chat': [withUrl, evil] } });
    await flush();
    click(tab('claude-chat'));
    await flush();
    expect(rows()[0]!.textContent).toContain('6 mensagens');
    click(rows()[0]!);
    expect(document.querySelector('[data-ui="external-chat-link"]')!.textContent).toContain(`https://claude.ai/chat/${CHAT}`);
    expect(document.querySelector('[data-ui="external-resume"]')).toBeNull();
    fireEvent.click(btn('Abrir no navegador'), { detail: 0 }); // keyboard: refused
    expect(t.actions.openChat).not.toHaveBeenCalled();
    click(btn('Abrir no navegador'));
    expect(t.actions.openChat).toHaveBeenCalledWith(CHAT);
    click(btn('Copiar link'));
    expect(t.actions.copy).toHaveBeenCalledWith('claude_chat_link', CHAT);
    goBack();
    click(rows()[1]!);
    expect(document.querySelector('[data-ui="external-chat-link"]')).toBeNull();
    expect(screen.queryByText(/evil/)).toBeNull();
  });

  it('main refusing "Abrir no navegador" (linkRefusedAt in external_state) shows the PT-BR notice (never on open)', async () => {
    const t = mount({ external: { chatExport: { busy: false, conversations: 1, at: 1 } } });
    await flush();
    expect(screen.queryByText(LINK_REFUSED)).toBeNull();
    t.push({ chatExport: { busy: false, conversations: 1, at: 1 }, linkRefusedAt: 50 });
    expect(screen.getByRole('alert').textContent).toBe(LINK_REFUSED);
    expect(LINK_REFUSED).toBe('não foi possível abrir o link — atualize a lista');
  });
});

describe('ExternalSessionsDialog — names and the index (Item 0)', () => {
  const aliased: ExternalSession = { ...claude, alias: 'E-book', recentlyActive: true };

  it('an alias is the name shown (the tool title stays in the background); "ativa agora" marks a recently active session', async () => {
    mount({ sessions: { claude: [aliased, claudeNoCwd], codex: [], opencode: [], 'claude-chat': [] } });
    await flush();
    const first = rows()[0]!;
    expect(first.querySelector('.jx-row-title')?.textContent).toContain('E-book');
    expect(first.querySelector('.jx-row-title')?.textContent).toContain('apelido');
    expect(first.querySelector('.jx-row-title')?.textContent).toContain('ativa agora');
    expect(first.querySelector('.jx-row-meta')?.textContent).toContain('Corrige o login');
    expect(rows()[1]!.textContent).not.toContain('ativa agora');
    // the search also finds it by the alias
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'e-book' } });
    expect(rows()).toHaveLength(1);
  });

  it('Renomear… → the field → Salvar sends the clean alias and the row shows it; Remover apelido sends an empty one', async () => {
    const t = mount();
    await flush();
    click(rows()[0]!);
    click(btn('Renomear…'));
    fireEvent.change(screen.getByRole('textbox', { name: /Apelido/ }), { target: { value: 'Landing  page' } });
    click(btn('Salvar'));
    await flush();
    expect(t.actions.renameExternal).toHaveBeenCalledWith('claude', UUID_A, 'Landing  page');
    // the action collapses the spaces (actions.ts); the dialog shows what the daemon answered
    expect(title()).toContain('Landing');
    click(btn('Renomear…'));
    click(btn('Remover apelido'));
    await flush();
    expect(t.actions.renameExternal).toHaveBeenLastCalledWith('claude', UUID_A, '');
    expect(title()).toBe('Corrige o login');
    goBack();
    expect(rows()[0]!.querySelector('.jx-row-title')?.textContent).toContain('Corrige o login');
  });

  it('a rename that fails says so with a fixed text; the claude.ai tab has no Renomear…', async () => {
    const t = mount();
    await flush();
    (t.actions.renameExternal as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('C:\\segredo'));
    click(rows()[0]!);
    click(btn('Renomear…'));
    fireEvent.change(screen.getByRole('textbox', { name: /Apelido/ }), { target: { value: 'X' } });
    click(btn('Salvar'));
    await flush();
    expect(screen.getByRole('alert').textContent).toBe('não consegui renomear');
    expect(document.body.textContent).not.toContain('segredo');
    goBack();
    click(tab('claude-chat'));
    await flush();
    click(rows()[0]!);
    expect(screen.queryByRole('button', { name: 'Renomear…' })).toBeNull();
  });

  it('titles, aliases and folders from the daemon are shown clean', async () => {
    const hostile: ExternalSession = { ...claude, title: 'T\u202Eitulo\u001b[2J', alias: 'A\u200Blias\u202E', cwd: 'D:\\x\u202E\u001b[2Jy' };
    mount({ sessions: { claude: [hostile], codex: [], opencode: [], 'claude-chat': [] } });
    await flush();
    click(rows()[0]!);
    expect(document.body.textContent).not.toContain('\u202E');
    expect(document.body.textContent).not.toContain('\u001b');
    expect(document.body.textContent).not.toContain('\u200B');
  });

  it('the banner offers "Conhecer todas (recomendado)" while the index is off, sets mode all and goes away; with the index on there is none', async () => {
    const off: ExternalIndexStatus = { ...INDEX_ON, mode: 'off', persisted: false };
    const t = mount({ index: off });
    await flush();
    expect(screen.getByText('O Jarbas ainda não conhece todas as suas sessões.')).toBeTruthy();
    click(btn('Conhecer todas (recomendado)'));
    await flush();
    expect(t.actions.setIndex).toHaveBeenCalledWith('all');
    expect(screen.queryByText('O Jarbas ainda não conhece todas as suas sessões.')).toBeNull();
    cleanup();
    mount();
    await flush();
    expect(screen.queryByText('O Jarbas ainda não conhece todas as suas sessões.')).toBeNull();
  });
});

describe('external model helpers', () => {
  it('filterSessions: case- and accent-insensitive over title and cwd', () => {
    expect(filterSessions([claude, codex], 'LOGIN')).toEqual([claude]);
    expect(filterSessions([claude, codex], 'lib')).toEqual([codex]);
    expect(filterSessions([{ ...claude, title: 'Configuração' }], 'configuracao')).toHaveLength(1);
    expect(filterSessions([claude, codex], '  ')).toEqual([claude, codex]);
  });
  it('flattenForPrompt: one line for claude without the cmd-unsafe characters, a leading special char dropped, ≤ 8000; other presets keep the lines', () => {
    const claudeP = flattenForPrompt('!Objetivo: "x" 100%\r\nEstado: y\u0000', 'claude');
    expect(claudeP).toBe('Objetivo: x 100 · Estado: y');
    expect(flattenForPrompt('a'.repeat(9000), 'claude')).toHaveLength(8000);
    expect(flattenForPrompt('-x', 'claude')).toBe('x');
    expect(flattenForPrompt('Objetivo: "x"\nEstado: y', 'codex')).toBe('Objetivo: "x"\nEstado: y');
  });
  it('splitNotes: whole lines packed under TASK_NOTE_MAX, long lines hard-cut, at most 8 notes', () => {
    const notes = splitNotes(['a'.repeat(300), 'b'.repeat(300), 'c'.repeat(600)].join('\n'));
    expect(notes).toEqual(['a'.repeat(300), 'b'.repeat(300), 'c'.repeat(TASK_NOTE_MAX), 'c'.repeat(100)]);
    expect(splitNotes('x'.repeat(10_000))).toHaveLength(8);
    expect(splitNotes('  \n ')).toEqual([]);
  });
  it('sizeLabel / sizeOrCount / rowMeta: size for files, the exact count for claude.ai, nothing for opencode', () => {
    expect(sizeLabel(512)).toBe('512 B');
    expect(sizeLabel(850 * 1024)).toBe('850 KB');
    expect(sizeLabel(12_900_000)).toBe('12 MB');
    expect(sizeLabel(3.5 * 1024 * 1024)).toBe('3,5 MB');
    expect(sizeLabel(250 * 1024 * 1024)).toBe('250 MB');
    expect(sizeOrCount(claude)).toBe('12 MB');
    expect(sizeOrCount(chat)).toBe('6 mensagens');
    expect(sizeOrCount({ ...chat, messages: 1 })).toBe('1 mensagem');
    expect(sizeOrCount({ ...codex, provider: 'opencode', bytes: undefined })).toBeUndefined();
    expect(rowMeta(claude, 'aberta')).toBe(`code\\app · última atividade ${whenLabel(claude.updatedAt)} · 12 MB`);
    expect(rowMeta({ ...codex, openInJarbas: true }, 'aberta')).toBe(`code\\lib · última atividade ${whenLabel(2)} · só transferir · aberta`);
  });
  it('taskTitleFrom and matchProject', () => {
    expect(taskTitleFrom(claude)).toBe('Corrige o login');
    expect(taskTitleFrom({ ...claude, title: '' })).toBe('Sessão Claude Code');
    expect(taskTitleFrom({ ...claude, title: 'x'.repeat(200) })).toHaveLength(120);
    expect(matchProject([project], 'd:\\CODE\\app', true)).toBe(project);
    expect(matchProject([project], 'd:\\CODE\\app', false)).toBeUndefined();
    expect(matchProject([project], undefined, true)).toBeUndefined();
  });
});
