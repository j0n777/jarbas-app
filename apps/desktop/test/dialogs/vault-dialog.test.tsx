// @vitest-environment jsdom
import { DEFAULT_VAULT_SETTINGS, type VaultSettings, type VaultStatus } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRAIN_DESTINATION_UNKNOWN } from '../../src/renderer/brain/privacy';
import { providerWarning, VaultDialog, type VaultDialogProps } from '../../src/renderer/dialogs/Vault';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';
import type { VaultActions } from '../../src/renderer/vault/actions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const status: VaultStatus = { state: 'ok', notes: 12, truncated: false, scanning: false, mapAt: 1000, mapChars: 812, mapUserOwned: false };
const withFolder: VaultSettings = { ...DEFAULT_VAULT_SETTINGS, folder: 'C:\\Users\\Ana\\Notas\\Cofre', exclude: ['Privado'] };

function setup(initial: VaultSettings = withFolder, st: VaultStatus = status, over: Partial<VaultActions> = {}, brain?: VaultDialogProps['brain']) {
  let settings = initial;
  const actions = {
    pickFolder: vi.fn(async () => 'C:\\Outro\\Vault' as string | undefined),
    settings: vi.fn(async () => settings),
    status: vi.fn(async () => st),
    refreshMap: vi.fn(async () => st),
    set: vi.fn(async (patch: Record<string, unknown>) => {
      settings = { ...settings, ...patch, reflexao: { ...settings.reflexao, ...((patch.reflexao as object | undefined) ?? {}) } } as VaultSettings;
      return settings;
    }),
    reflections: vi.fn(async () => []),
    reflectNow: vi.fn(),
    createTaskFromReflection: vi.fn(),
    skillProposals: vi.fn(async () => []),
    dismissSkill: vi.fn(),
    undoAuto: vi.fn(),
    ...over,
  } as unknown as VaultActions & { set: ReturnType<typeof vi.fn>; settings: ReturnType<typeof vi.fn>; pickFolder: ReturnType<typeof vi.fn>; refreshMap: ReturnType<typeof vi.fn> };
  let state: UiState = { ...initialState, conn: 'open' };
  const seen: UiAction[] = [];
  const onClose = vi.fn();
  const dispatch = (a: UiAction) => {
    seen.push(a);
    state = reduce(state, a);
    view.rerender(<VaultDialog state={state} actions={actions} dispatch={dispatch} onClose={onClose} trustedOnly={false} {...(brain ? { brain } : {})} />);
  };
  const view = render(<VaultDialog state={state} actions={actions} dispatch={dispatch} onClose={onClose} trustedOnly={false} {...(brain ? { brain } : {})} />);
  return { actions, seen, onClose };
}

describe('VaultDialog', () => {
  it('the provider warning names the active brain: an API provider is not "a Anthropic"', async () => {
    setup(withFolder, status, {}, { settings: vi.fn(async () => ({ provider: 'gemini' as const, apis: [], customUrl: '' })), routerSettings: vi.fn(async () => Promise.reject(new Error('x'))) });
    await flush();
    expect(screen.getByText(/Gemini \(API\)/).textContent).toContain('vão para Gemini (API)');
    expect(screen.queryByText(/Anthropic/)).toBeNull();
  });

  it('loads the settings and status; the folder shows only its name (the full path is the tooltip)', async () => {
    setup();
    await flush();
    const path = screen.getByText('Cofre');
    expect(path.getAttribute('title')).toBe('C:\\Users\\Ana\\Notas\\Cofre');
    expect(screen.queryByText(/Users\\Ana/)).toBeNull();
    expect(screen.getByLabelText('Situação do vault').textContent).toContain('12 notas encontradas');
    expect(screen.getByLabelText('Situação do vault').textContent).toContain('812 caracteres');
    expect(screen.getByText(providerWarning(BRAIN_DESTINATION_UNKNOWN))).toBeTruthy();
  });

  it('with no folder chosen there is only the choice: no status, scope, exclusions or provider warning', async () => {
    setup(DEFAULT_VAULT_SETTINGS, { ...status, state: 'sem_vault' });
    await flush();
    expect(screen.getByRole('button', { name: 'Escolher pasta…' }).className).toContain('primary');
    expect(screen.queryByLabelText('Situação do vault')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByLabelText('Pastas que o Jarbas não lê')).toBeNull();
    expect(screen.queryByText(providerWarning(BRAIN_DESTINATION_UNKNOWN))).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('a chosen folder that is gone says so and offers another one', async () => {
    setup(withFolder, { ...status, state: 'pasta_ausente' });
    await flush();
    expect(screen.getByText('A pasta escolhida não existe mais. Escolha outra.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Trocar pasta…' }).className).toContain('primary');
  });

  it('"Escolher pasta…" uses the native picker and sends only the folder it returned; a cancel sends nothing', async () => {
    const t = setup(DEFAULT_VAULT_SETTINGS, { ...status, state: 'sem_vault' });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Escolher pasta…' }));
    await flush();
    expect(t.actions.pickFolder).toHaveBeenCalled();
    expect(t.actions.set).toHaveBeenCalledWith({ folder: 'C:\\Outro\\Vault' });
    cleanup();
    const c = setup(DEFAULT_VAULT_SETTINGS, status, { pickFolder: vi.fn(async () => undefined) });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Escolher pasta…' }));
    await flush();
    expect(c.actions.set).not.toHaveBeenCalled();
  });

  it('the scope radios and the exclusion list send their patch', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('radio', { name: /Só a pasta Jarbas/ }));
    await flush();
    expect(t.actions.set).toHaveBeenCalledWith({ scope: 'jarbas' });
    fireEvent.change(screen.getByLabelText('Pastas que o Jarbas não lê'), { target: { value: 'Diário' } });
    fireEvent.click(screen.getByRole('button', { name: 'Excluir pasta' }));
    await flush();
    expect(t.actions.set).toHaveBeenCalledWith({ exclude: ['Privado', 'Diário'] });
    fireEvent.click(screen.getByRole('button', { name: 'Remover Privado da exclusão' }));
    await flush();
    expect(t.actions.set).toHaveBeenLastCalledWith({ exclude: ['Diário'] });
    // a name with a separator cannot be added
    fireEvent.change(screen.getByLabelText('Pastas que o Jarbas não lê'), { target: { value: 'a/b' } });
    expect((screen.getByRole('button', { name: 'Excluir pasta' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('"Atualizar mapa" asks for a refresh and shows the new status', async () => {
    const t = setup();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Atualizar mapa' }));
    await flush();
    expect(t.actions.refreshMap).toHaveBeenCalled();
    expect(t.seen.some((a) => a.type === 'ui:vault_status_loaded')).toBe(true);
  });

  it('warns when JARBAS.md is the user own', async () => {
    setup(withFolder, { ...status, mapUserOwned: true });
    await flush();
    expect(screen.getByText(/Já existe um JARBAS.md seu/)).toBeTruthy();
  });

  it('a folder name with markup is shown as text', async () => {
    setup({ ...withFolder, folder: 'C:\\x\\<img src=x onerror=alert(1)>' });
    await flush();
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
  });
});
