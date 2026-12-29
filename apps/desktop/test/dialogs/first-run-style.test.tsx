// @vitest-environment jsdom
import type { AutonomyLevel, PermissionStyle } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FirstRunDialog } from '../../src/renderer/dialogs/FirstRun';
import { FirstRunStyle } from '../../src/renderer/dialogs/FirstRunStyle';
import type { ExternalActions } from '../../src/renderer/external/actions';
import { type OnboardingActions, onboardingActions } from '../../src/renderer/first-run/actions';
import { STEP_ORDER, STEP_TITLE } from '../../src/renderer/first-run/model';
import type { RequestInput, Rpc } from '../../src/renderer/rpc';
import { initialState } from '../../src/renderer/state/reducers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const flush = () => act(async () => {});
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
const btn = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;

function actions(over: Partial<OnboardingActions> = {}, level: AutonomyLevel = 'perguntar', style: PermissionStyle = 'balanced') {
  const base = {
    accounts: vi.fn(async () => ({ accounts: [], checkedAt: 1 })),
    openLogin: vi.fn(async () => {}),
    firstRun: vi.fn(),
    getName: vi.fn(async () => ''),
    setName: vi.fn(async () => {}),
    getStyle: vi.fn(async () => style),
    setStyle: vi.fn(async () => {}),
    autonomyLevel: vi.fn(async () => level),
    setLevel: vi.fn(async () => {}),
  };
  return { ...base, ...over } as typeof base;
}

/** The dialog opened straight on the style step (Avançar x3). */
async function atStyleStep(onboarding: OnboardingActions, trustedOnly = false) {
  const external = {
    indexStatus: vi.fn(async () => ({ mode: 'off', scanning: false, persisted: false, total: 0, byProvider: { claude: 0, codex: 0, opencode: 0 }, folders: [], scopeFolders: [] })),
    setIndex: vi.fn(),
  } as unknown as ExternalActions;
  const onClose = vi.fn();
  render(<FirstRunDialog state={{ ...initialState, conn: 'open', firstRun: 'pending' }} onboarding={onboarding} external={external} onClose={onClose} trustedOnly={trustedOnly} />);
  for (let i = 0; i < 3; i++) {
    click(btn('Avançar'));
    await flush();
  }
  await flush();
  return { onClose };
}
const radio = (name: RegExp) => screen.getByRole('radio', { name }) as HTMLInputElement;

describe('first-run model', () => {
  it('the style step sits between Sessões and Voz', () => {
    expect(STEP_ORDER).toEqual(['welcome', 'accounts', 'sessions', 'style', 'voice', 'jarvis', 'done']);
    expect(STEP_TITLE.jarvis).toBe('Modo Jarvis');
    expect(STEP_TITLE.style).toBe('Estilo de uso');
  });
});

describe('Estilo de uso (tutorial step): one explicit question', () => {
  it('asks "Quanto posso fazer sozinho nos seus projetos?" with two answers, the one in force marked, and selecting writes nothing', async () => {
    const o = actions();
    await atStyleStep(o);
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Estilo de uso');
    expect(screen.getByRole('radiogroup', { name: 'Quanto posso fazer sozinho nos seus projetos?' })).toBeTruthy();
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    // the default level is Perguntar: that is what is marked, the recommendation is only a label
    expect(radio(/^Perguntar sempre/).checked).toBe(true);
    expect(radio(/^Automático \(recomendado\)/).checked).toBe(false);
    expect(document.body.textContent).not.toContain('Autônomo total');
    expect(document.body.textContent).not.toContain('Mais automático');
    click(radio(/^Perguntar sempre/));
    click(radio(/^Automático/));
    expect(o.setStyle).not.toHaveBeenCalled();
    expect(o.setLevel).not.toHaveBeenCalled();
  });

  it.each<AutonomyLevel>(['perguntar', 'planejar', 'automatico', 'autonomo_total'])('Seguir without touching the radio never changes the level (level %s)', async (level) => {
    const o = actions({}, level);
    await atStyleStep(o);
    click(btn('Seguir'));
    await flush();
    expect(o.setLevel).not.toHaveBeenCalled();
    expect(o.setStyle).toHaveBeenCalledWith('balanced');
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Voz');
  });

  it('the radio starts on the level in force: Perguntar/Planejar → Perguntar sempre; Automático and above → Automático', async () => {
    for (const [level, marked] of [['planejar', /^Perguntar sempre/], ['perguntar', /^Perguntar sempre/], ['automatico', /^Automático/], ['autonomo_total', /^Automático/]] as const) {
      cleanup();
      await atStyleStep(actions({}, level));
      expect(radio(marked).checked, level).toBe(true);
    }
  });

  it('clicking the option already marked is not a choice (no change event)', async () => {
    const o = actions({}, 'perguntar');
    await atStyleStep(o);
    // the already-marked option clicked again fires no change: still untouched
    click(radio(/^Perguntar sempre/));
    click(btn('Seguir'));
    await flush();
    expect(o.setLevel).not.toHaveBeenCalled();
  });

  it('Seguir with Automático picked from Perguntar: saves "balanced" and raises the global level to Automático only', async () => {
    const o = actions({}, 'perguntar');
    await atStyleStep(o);
    click(radio(/^Automático/));
    click(btn('Seguir'));
    await flush();
    expect(o.setStyle).toHaveBeenCalledWith('balanced');
    expect(o.setLevel).toHaveBeenCalledTimes(1);
    expect(o.setLevel).toHaveBeenCalledWith('automatico');
    expect(o.setStyle.mock.invocationCallOrder[0]!).toBeLessThan(o.setLevel.mock.invocationCallOrder[0]!);
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Voz');
  });

  it('a style that is already more automatic is kept when Automático is chosen', async () => {
    const o = actions({}, 'planejar', 'auto');
    await atStyleStep(o);
    click(radio(/^Automático/));
    click(btn('Seguir'));
    await flush();
    expect(o.setStyle).toHaveBeenCalledWith('auto');
    expect(o.setLevel).toHaveBeenCalledWith('automatico');
  });

  it('Perguntar sempre from Automático: saves "decide" and lowers to Perguntar; from Perguntar it only saves the style', async () => {
    const lowered = actions({}, 'automatico');
    await atStyleStep(lowered);
    click(radio(/^Perguntar sempre/));
    click(btn('Seguir'));
    await flush();
    expect(lowered.setStyle).toHaveBeenCalledWith('decide');
    expect(lowered.setLevel).toHaveBeenCalledWith('perguntar');
    cleanup();
    const same = actions({}, 'perguntar');
    await atStyleStep(same);
    click(radio(/^Automático/));
    click(radio(/^Perguntar sempre/));
    click(btn('Seguir'));
    await flush();
    expect(same.setStyle).toHaveBeenCalledWith('decide');
    expect(same.setLevel).not.toHaveBeenCalled();
  });

  it.each<AutonomyLevel>(['automatico', 'autonomo_total'])('Automático when the level is already %s changes nothing (never lowers, never raises to total)', async (level) => {
    const o = actions({}, level);
    await atStyleStep(o);
    click(btn('Seguir'));
    await flush();
    expect(o.setStyle).toHaveBeenCalledWith('balanced');
    expect(o.setLevel).not.toHaveBeenCalled();
  });

  it('when the level cannot be read no level call is made (the style is still saved)', async () => {
    const o = actions({ autonomyLevel: vi.fn(async () => Promise.reject(new Error('x'))) });
    await atStyleStep(o);
    click(btn('Seguir'));
    await flush();
    expect(o.setStyle).toHaveBeenCalledWith('balanced');
    expect(o.setLevel).not.toHaveBeenCalled();
  });

  it('reopened later, Perguntar sempre comes marked only when that is what is in force', async () => {
    const o = actions({}, 'perguntar', 'decide');
    await atStyleStep(o);
    expect(radio(/^Perguntar sempre/).checked).toBe(true);
    cleanup();
    const p = actions({}, 'automatico', 'decide');
    await atStyleStep(p);
    expect(radio(/^Automático/).checked).toBe(true);
  });

  it('a failure to save shows an error and does not advance', async () => {
    const o = actions({ setStyle: vi.fn(async () => Promise.reject(new Error('rede'))) });
    await atStyleStep(o);
    click(btn('Seguir'));
    await flush();
    expect(screen.getByRole('alert').textContent).toMatch(/Não consegui gravar/);
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Estilo de uso');
    expect(o.setLevel).not.toHaveBeenCalled();
  });

  it('a failure to change the level also stops there, with the choice already saved', async () => {
    const o = actions({ setLevel: vi.fn(async () => Promise.reject(new Error('recusado'))) });
    await atStyleStep(o);
    click(radio(/^Automático/));
    click(btn('Seguir'));
    await flush();
    expect(o.setStyle).toHaveBeenCalledWith('balanced');
    expect(screen.getByRole('alert').textContent).toMatch(/nível/);
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toContain('Estilo de uso');
  });

  it('Pular, Voltar and closing write nothing', async () => {
    const o = actions();
    const { onClose } = await atStyleStep(o);
    click(radio(/^Perguntar sempre/));
    click(btn('Voltar'));
    await flush();
    expect(o.setStyle).not.toHaveBeenCalled();
    click(btn('Avançar'));
    await flush();
    click(btn('Pular'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(o.setStyle).not.toHaveBeenCalled();
    expect(o.setLevel).not.toHaveBeenCalled();
  });

  it('a synthetic (untrusted) click on Seguir does nothing when trustedOnly is on', async () => {
    const o = actions();
    await atStyleStep(o, true);
    click(btn('Seguir'));
    await flush();
    expect(o.setStyle).not.toHaveBeenCalled();
    expect(o.setLevel).not.toHaveBeenCalled();
  });

  it('the step on its own renders without a dialog around it', async () => {
    const o = actions({}, 'automatico');
    render(<FirstRunStyle onboarding={o} guard={{ current: undefined }} />);
    await flush();
    expect(radio(/^Automático/).checked).toBe(true);
  });
});

describe('onboardingActions (style and level)', () => {
  const fake = (handler: (r: RequestInput) => unknown) => {
    const calls: RequestInput[] = [];
    const rpc: Rpc = { request: vi.fn(async (r: RequestInput) => (calls.push(r), handler(r))), pickFolder: vi.fn(), dispose: () => {} };
    return { calls, onboarding: onboardingActions(rpc, { send: vi.fn() } as never) };
  };

  it('setLevel asks for the global default with no acknowledgement; the style travels by name', async () => {
    const { calls, onboarding } = fake(() => null);
    await onboarding.setLevel('automatico');
    await onboarding.setLevel('perguntar');
    await onboarding.setStyle('decide');
    expect(calls).toEqual([
      { type: 'set_autonomy', projectRoot: null, level: 'automatico' },
      { type: 'set_autonomy', projectRoot: null, level: 'perguntar' },
      { type: 'set_permission_style', style: 'decide' },
    ]);
    expect(JSON.stringify(calls)).not.toContain('acknowledgeRisk');
    expect(JSON.stringify(calls)).not.toContain('autonomo_total');
  });

  it('getStyle and autonomyLevel validate the answers (garbage is an error)', async () => {
    const good = fake((r) => (r.type === 'get_permission_style' ? 'auto' : { global: 'perguntar', projects: {} }));
    expect(await good.onboarding.getStyle()).toBe('auto');
    expect(await good.onboarding.autonomyLevel()).toBe('perguntar');
    const bad = fake(() => 'nada');
    await expect(bad.onboarding.getStyle()).rejects.toThrow();
    await expect(bad.onboarding.autonomyLevel()).rejects.toThrow();
  });
});
