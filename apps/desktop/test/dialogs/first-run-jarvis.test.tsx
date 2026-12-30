// @vitest-environment jsdom
import { JARVIS_ROUTINE, type Routine, type RoutinesState } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FirstRunDialog } from '../../src/renderer/dialogs/FirstRun';
import type { ExternalActions } from '../../src/renderer/external/actions';
import type { OnboardingActions } from '../../src/renderer/first-run/actions';
import { JARVIS_CHECK_LABEL, JARVIS_NOTICE, JARVIS_STEPS, JARVIS_UNAVAILABLE, JARVIS_VOICE_OFF } from '../../src/renderer/first-run/model';
import type { RoutineActions } from '../../src/renderer/routines/actions';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const sample: Routine = { id: 'tres-palmas', name: 'Três palmas', enabled: false, trigger: { kind: 'claps3' }, actions: [{ kind: 'speak', text: 'Pois não.' }, { kind: 'briefing' }] };
const jarvis = (enabled: boolean): Routine => ({ ...JARVIS_ROUTINE, enabled });

function mount(routines: RoutinesState | undefined, opts: { voiceOn?: boolean } = {}) {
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
  const actions = { set: vi.fn(), delete: vi.fn(), run: vi.fn(), stop: vi.fn(), search: vi.fn<RoutineActions['search']>(async () => ({ status: 'closed', tracks: [] })) } satisfies RoutineActions;
  const onClose = vi.fn();
  const state = (r: RoutinesState | undefined): UiState => ({
    ...initialState,
    conn: 'open',
    firstRun: 'pending',
    ...(r ? { routines: r } : {}),
    ...(opts.voiceOn ? { voice: { enabled: true, engines: { whisper: 'ready', piper: 'ready' } } as unknown as UiState['voice'] } : {}),
  });
  const view = (r: RoutinesState | undefined) => (
    <FirstRunDialog state={state(r)} onboarding={onboarding} external={external} onClose={onClose} trustedOnly={false} routines={actions} />
  );
  const r = render(view(routines));
  return { actions, onClose, onboarding, push: (n: RoutinesState) => r.rerender(view(n)) };
}
const btn = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
const box = () => screen.getByRole('checkbox', { name: JARVIS_CHECK_LABEL }) as HTMLInputElement;
/** Walks to the Modo Jarvis step (the welcome has nothing typed, the others just advance; the style step saves first). */
async function toJarvis() {
  for (let i = 0; i < 8 && !document.querySelector('[data-step="jarvis"]'); i++) {
    click(screen.queryByRole('button', { name: 'Avançar' }) ?? btn('Seguir'));
    await act(async () => {});
  }
}
const advance = async () => {
  click(btn('Avançar'));
  await act(async () => {});
};

describe('tutorial step "Modo Jarvis"', () => {
  it('sits between Voz and Pronto, says what happens in order and always shows the notice', async () => {
    mount({ routines: [sample] });
    await toJarvis();
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Modo Jarvis');
    for (const l of JARVIS_STEPS) expect(screen.getByText(l)).toBeTruthy();
    // the five moments are a numbered timeline, in order
    const moments = screen.getByRole('list', { name: 'O que acontece, em ordem' }).querySelectorAll(':scope > li');
    expect([...moments].map((li) => li.querySelector('.jfr-dot')?.textContent)).toEqual(['1', '2', '3', '4', '5']);
    expect([...moments].map((li) => li.querySelector('.jfr-moment')?.textContent)).toEqual([...JARVIS_STEPS]);
    expect(screen.getByText(JARVIS_NOTICE)).toBeTruthy();
    expect(JARVIS_NOTICE).toBe('Os três sites (End Times, Jornal Bitcoin e GasNow) são do criador do Jarbas. Dá para trocar tudo em Menu → Capacidades → Rotinas.');
    await advance();
    expect(screen.getByRole('button', { name: 'Concluir' })).toBeTruthy();
  });

  it('the box starts checked when the routine does not exist, shows its real state when it does; the claps line follows the voice', async () => {
    mount({ routines: [sample] });
    await toJarvis();
    expect(box().checked).toBe(true);
    expect(screen.getByText('Começa com: três palmas.')).toBeTruthy();
    expect(screen.getByText(JARVIS_VOICE_OFF)).toBeTruthy();
    cleanup();
    mount({ routines: [jarvis(false)] }, { voiceOn: true });
    await toJarvis();
    expect(box().checked).toBe(false);
    expect(screen.queryByText(JARVIS_VOICE_OFF)).toBeNull();
    cleanup();
    mount({ routines: [{ ...sample, enabled: true }] });
    await toJarvis();
    expect(screen.getByText(/Começa com: frase “modo jarvis”/)).toBeTruthy();
  });

  it('Avançar checked creates it ON (the untouched sample is deleted first); nothing is sent before that', async () => {
    const t = mount({ routines: [sample] });
    await toJarvis();
    expect(t.actions.set).not.toHaveBeenCalled();
    await advance();
    expect(t.actions.delete).toHaveBeenCalledWith('tres-palmas');
    expect(t.actions.set).toHaveBeenCalledWith({ ...JARVIS_ROUTINE, enabled: true });
    expect(screen.getByRole('button', { name: 'Concluir' })).toBeTruthy();
  });

  it('Avançar unchecked sends nothing when it does not exist, and switches an existing one off', async () => {
    const t = mount({ routines: [sample] });
    await toJarvis();
    fireEvent.click(box());
    await advance();
    expect(t.actions.set).not.toHaveBeenCalled();
    expect(t.actions.delete).not.toHaveBeenCalled();
    cleanup();
    const u = mount({ routines: [jarvis(true)] });
    await toJarvis();
    fireEvent.click(box());
    await advance();
    expect(u.actions.set).toHaveBeenCalledWith({ ...JARVIS_ROUTINE, enabled: false });
  });

  it('Pular sends nothing to the routines', async () => {
    const t = mount({ routines: [sample] });
    await toJarvis();
    click(btn('Pular'));
    expect(t.actions.set).not.toHaveBeenCalled();
    expect(t.actions.delete).not.toHaveBeenCalled();
    expect(t.actions.run).not.toHaveBeenCalled();
    expect(t.onClose).toHaveBeenCalledTimes(1);
  });

  it('a full list is refused on Avançar with a message and the step stays', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...sample, id: `r-${i}`, trigger: { kind: 'daily' as const, hour: 9, minute: i } }));
    const t = mount({ routines: many });
    await toJarvis();
    await advance();
    expect(screen.getByRole('alert').textContent).toContain('20 rotinas');
    expect(t.actions.set).not.toHaveBeenCalled();
    expect(document.querySelector('[data-step="jarvis"]')).toBeTruthy();
  });

  it('"Testar agora" applies the plan with the box and runs modo-jarvis; while it runs the button is "Parar" and what was said is plain text', async () => {
    const t = mount({ routines: [sample] });
    await toJarvis();
    fireEvent.click(box()); // unchecked: tested but left off
    click(btn('Testar agora'));
    expect(t.actions.set).toHaveBeenCalledWith({ ...JARVIS_ROUTINE, enabled: false });
    expect(t.actions.run).toHaveBeenCalledWith('modo-jarvis');
    click(btn('Testar agora'));
    expect(t.actions.run).toHaveBeenCalledTimes(1); // held until main answers
    t.push({ routines: [jarvis(false)], running: 'modo-jarvis', said: 'Bom dia, Ana.\n<i>x</i>' });
    expect(screen.queryByRole('button', { name: 'Testar agora' })).toBeNull();
    click(btn('Parar'));
    expect(t.actions.stop).toHaveBeenCalledTimes(1);
    const log = screen.getByRole('log', { name: 'O que o Jarbas disse' });
    expect(Array.from(log.children).map((c) => c.textContent)).toEqual(['Bom dia, Ana.', '<i>x</i>']);
    t.push({ routines: [jarvis(false)], said: 'Bom dia, Ana.' });
    expect(btn('Testar agora')).toBeTruthy();
  });

  it('"Testar agora" on an existing routine already as the box says only runs it', async () => {
    const t = mount({ routines: [jarvis(true)] });
    await toJarvis();
    click(btn('Testar agora'));
    expect(t.actions.set).not.toHaveBeenCalled();
    expect(t.actions.run).toHaveBeenCalledWith('modo-jarvis');
  });

  it('without routines_state the step says it is unavailable and Avançar just moves on', async () => {
    const t = mount(undefined);
    await toJarvis();
    expect(screen.getByText(JARVIS_UNAVAILABLE)).toBeTruthy();
    await advance();
    expect(screen.getByRole('button', { name: 'Concluir' })).toBeTruthy();
    expect(t.actions.set).not.toHaveBeenCalled();
  });
});
