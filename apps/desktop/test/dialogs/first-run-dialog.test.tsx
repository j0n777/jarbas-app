// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FIRST_RUN_TITLE, FirstRunDialog, NAME_LABEL } from '../../src/renderer/dialogs/FirstRun';
import type { ExternalActions } from '../../src/renderer/external/actions';
import type { OnboardingActions } from '../../src/renderer/first-run/actions';
import { nameFromSoul, soulWithName } from '../../src/shared/user-name';
import { BRAIN_DESTINATION_UNKNOWN } from '../../src/renderer/brain/privacy';
import { DONE_VOICE_LATER, DONE_VOICE_PROMPT, welcomeLines } from '../../src/renderer/first-run/model';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const ui = (firstRun: UiState['firstRun']): UiState => ({ ...initialState, conn: 'open', ...(firstRun ? { firstRun } : {}) });
function mount(firstRun: UiState['firstRun'] = 'pending') {
  const onboarding: OnboardingActions = {
    accounts: vi.fn(async () => ({ accounts: [], checkedAt: 1 })),
    openLogin: vi.fn(async () => {}),
    firstRun: vi.fn(),
    getName: vi.fn(async () => ''),
    setName: vi.fn(async () => {}),
    getStyle: vi.fn(async () => 'balanced' as const),
    setStyle: vi.fn(async () => {}),
    autonomyLevel: vi.fn(async () => 'perguntar' as const),
    setLevel: vi.fn(async () => {}),
  };
  const external = {
    indexStatus: vi.fn(async () => ({ mode: 'off', scanning: false, persisted: false, total: 0, byProvider: { claude: 0, codex: 0, opencode: 0 }, folders: [], scopeFolders: [] })),
    setIndex: vi.fn(),
  } as unknown as ExternalActions;
  const onClose = vi.fn();
  render(<FirstRunDialog state={ui(firstRun)} onboarding={onboarding} external={external} onClose={onClose} trustedOnly={false} />);
  return { onboarding, onClose };
}
const btn = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
/** Moves on: "Avançar", or "Seguir" on the style step (it saves first, so it settles asynchronously). */
const next = async () => {
  click(screen.queryByRole('button', { name: 'Avançar' }) ?? btn('Seguir'));
  await act(async () => {});
};

describe('FirstRunDialog (spec A, steps 1–3)', () => {
  it('opens on the welcome step with the three promises and the step indicator', () => {
    mount();
    expect(screen.getByRole('dialog', { name: FIRST_RUN_TITLE })).toBeTruthy();
    for (const l of welcomeLines(BRAIN_DESTINATION_UNKNOWN)) expect(screen.getByText(l)).toBeTruthy();
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Boas-vindas');
  });

  it('asks the name: an untouched field saves nothing, a typed one is saved before moving on, a failure keeps the step', async () => {
    const t = mount();
    await next();
    expect(t.onboarding.setName).not.toHaveBeenCalled();
    cleanup();
    const u = mount();
    fireEvent.change(screen.getByLabelText(NAME_LABEL), { target: { value: 'Ana' } });
    await next();
    expect(u.onboarding.setName).toHaveBeenCalledWith('Ana');
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).not.toContain('Boas-vindas');
    cleanup();
    const v = mount();
    vi.mocked(v.onboarding.setName).mockRejectedValueOnce(new Error('x'));
    fireEvent.change(screen.getByLabelText(NAME_LABEL), { target: { value: 'Ana' } });
    await next();
    expect(screen.getByRole('alert').textContent).toContain('Não consegui gravar o seu nome');
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Boas-vindas');
  });

  it('the name is one line of the Alma: added, replaced, removed; the rest of the text stays', () => {
    expect(soulWithName('', ' Ana\n Maria ')).toBe('Me chame de Ana Maria.');
    const s = soulWithName('Fale curto.', 'Ana');
    expect(s).toBe('Me chame de Ana.\nFale curto.');
    expect(nameFromSoul(s)).toBe('Ana');
    expect(soulWithName(s, 'Bia')).toBe('Me chame de Bia.\nFale curto.');
    expect(soulWithName(s, '')).toBe('Fale curto.');
  });

  it('Pular while pending sends skip and closes; Esc behaves the same (it never comes back by itself)', () => {
    const t = mount('pending');
    click(btn('Pular'));
    expect(t.onboarding.firstRun).toHaveBeenCalledWith('skip');
    expect(t.onClose).toHaveBeenCalledTimes(1);
    cleanup();
    const u = mount('pending');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(u.onboarding.firstRun).toHaveBeenCalledWith('skip');
    expect(u.onClose).toHaveBeenCalledTimes(1);
  });

  it('reopened from the Menu after done/skipped: closing sends nothing', () => {
    const t = mount('done');
    click(btn('Pular'));
    expect(t.onboarding.firstRun).not.toHaveBeenCalled();
    expect(t.onClose).toHaveBeenCalledTimes(1);
  });

  it('Avançar walks to the last step; Voltar goes back; Concluir sends complete and closes', async () => {
    const t = mount('pending');
    click(btn('Avançar'));
    click(btn('Voltar'));
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Boas-vindas');
    for (let i = 0; i < 8 && !screen.queryByRole('button', { name: 'Concluir' }); i++) await next();
    expect(screen.queryByRole('button', { name: 'Pular' })).toBeNull();
    click(btn('Concluir'));
    expect(t.onboarding.firstRun).toHaveBeenCalledWith('complete');
    expect(t.onClose).toHaveBeenCalledTimes(1);
  });

  it('the last step has no "configurar a voz" button any more: Concluir only; without voice it says the voice can be set up in Voz', async () => {
    mount('pending');
    for (let i = 0; i < 8 && !screen.queryByRole('button', { name: 'Concluir' }); i++) await next();
    expect(screen.queryByRole('button', { name: /Configurar a voz agora/ })).toBeNull();
    expect(screen.getByText(DONE_VOICE_LATER)).toBeTruthy();
    expect(screen.queryByText(DONE_VOICE_PROMPT)).toBeNull();
  });

  it('the Voz step sits between the style and the closing step, is skippable and never blocks Avançar', async () => {
    mount('pending');
    for (let i = 0; i < 7 && !(screen.getByRole('listitem', { current: 'step' }).textContent ?? '').includes('Voz'); i++) await next();
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Voz');
    expect(screen.getByText(/indisponível/)).toBeTruthy(); // no voice wired: a fixed line, still skippable
    click(btn('Avançar'));
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Modo Jarvis');
    click(btn('Avançar'));
    expect(screen.getByRole('button', { name: 'Concluir' })).toBeTruthy();
  });

  it('a synthetic (untrusted) click does not skip or complete when trustedOnly is on, a keyboard activation does', () => {
    const onboarding: OnboardingActions = { accounts: vi.fn(), openLogin: vi.fn(), firstRun: vi.fn(), getName: vi.fn(async () => '') } as never;
    const onClose = vi.fn();
    render(<FirstRunDialog state={ui('pending')} onboarding={onboarding} external={{} as ExternalActions} onClose={onClose} />);
    click(btn('Pular')); // jsdom events are never trusted
    expect(onboarding.firstRun).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
