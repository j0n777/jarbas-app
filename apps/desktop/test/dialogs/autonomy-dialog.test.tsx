// @vitest-environment jsdom
import type { AutonomyState } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutonomyActions } from '../../src/renderer/autonomy/actions';
import { AutonomyDialog, LOCKS_TEXT, MISSION_CODEX_TEXT, MISSION_PLANNING, MISSION_TEXT, RISK_ITEMS, RISK_TEXT } from '../../src/renderer/dialogs/Autonomy';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const project = { root: 'c:\\proj', displayRoot: 'C:\\Proj', realRoot: 'C:\\Proj', name: 'jarbas', createdAt: 1 };
const st = (autonomy: AutonomyState | undefined): UiState => ({ ...initialState, conn: 'open', projects: [project], ...(autonomy ? { autonomy } : {}) });
function setup(autonomy: AutonomyState | undefined, set: AutonomyActions['set'] = vi.fn(async (): Promise<AutonomyState> => autonomy ?? { global: 'perguntar', projects: {} })) {
  const actions: AutonomyActions = { set, setMission: vi.fn(), setDecider: vi.fn(), setVoiceRisk: vi.fn() };
  const onClose = vi.fn();
  render(<AutonomyDialog state={st(autonomy)} actions={actions} onClose={onClose} trustedOnly={false} />);
  return { set, onClose };
}
const card = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const cards = () => ['Planejar', 'Perguntar', 'Automático', 'Autônomo total'].map(card);
const pressed = () => cards().filter((c) => c.getAttribute('aria-pressed') === 'true').map((c) => c.querySelector('.ja-level-name')!.textContent);
const ofProject = () => screen.getByRole('combobox', { name: 'Nível de jarbas' });
const release = () => screen.getByRole('button', { name: 'Liberar mesmo assim' });

describe('AutonomyDialog', () => {
  it('shows the levels from the daemon and what each one means; the fixed locks are always stated', () => {
    setup({ global: 'automatico', projects: { 'c:\\proj': 'planejar' } });
    expect(pressed()).toEqual(['Automático']);
    expect((ofProject() as HTMLSelectElement).value).toBe('planejar');
    expect(screen.getByRole('note').textContent).toContain('destrutivos ou ilegíveis sempre pedem o seu OK, em qualquer nível');
  });

  it('the level cards are buttons: the pressed one is inert, an arrow key applies nothing, and they are off while a change is in flight', async () => {
    const set = vi.fn(() => new Promise<AutonomyState>(() => {}));
    setup({ global: 'perguntar', projects: {} }, set);
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(card('Perguntar'));
    fireEvent.keyDown(card('Perguntar'), { key: 'ArrowRight' });
    expect(set).not.toHaveBeenCalled();
    fireEvent.click(card('Automático'));
    expect(set).toHaveBeenCalledExactlyOnceWith(null, 'automatico', false);
    expect(cards().map((c) => c.disabled)).toEqual([true, true, true, true]);
    expect(pressed()).toEqual(['Perguntar']);
  });

  it('the warning takes the place of the cards and lists every risk; the short lock sentence stays, the full text is under "Ver todas as travas"', () => {
    setup({ global: 'perguntar', projects: {} });
    expect(screen.getByRole('note').textContent).toBe('Comandos destrutivos ou ilegíveis sempre pedem o seu OK, em qualquer nível.');
    const details = screen.getByText('Ver todas as travas').closest('details')!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain(LOCKS_TEXT);
    fireEvent.click(card('Autônomo total'));
    expect(screen.queryByRole('button', { name: 'Planejar' })).toBeNull();
    const items = [...screen.getByRole('group', { name: 'Aviso de risco' }).querySelectorAll('li')].map((li) => li.textContent);
    expect(items).toEqual(RISK_ITEMS);
    expect(screen.getByRole('note')).toBeTruthy();
  });

  it('lowering or raising below "autônomo total" is sent at once, without the warning', async () => {
    const { set } = setup({ global: 'perguntar', projects: {} });
    fireEvent.click(card('Planejar'));
    await flush(); // the dialog is busy while a change is in flight
    fireEvent.change(ofProject(), { target: { value: 'automatico' } });
    await flush();
    expect(set).toHaveBeenNthCalledWith(1, null, 'planejar', false);
    expect(set).toHaveBeenNthCalledWith(2, 'c:\\proj', 'automatico', false);
    expect(screen.queryByRole('button', { name: 'Liberar mesmo assim' })).toBeNull();
  });

  it('"autônomo total" shows the risk warning; only a real mouse click on "Liberar mesmo assim" sends it, acknowledged', async () => {
    const { set } = setup({ global: 'perguntar', projects: {} });
    fireEvent.change(ofProject(), { target: { value: 'autonomo_total' } });
    expect(set).not.toHaveBeenCalled();
    for (const item of RISK_ITEMS) expect(screen.getByRole('group', { name: 'Aviso de risco' }).textContent).toContain(item);
    fireEvent.click(release(), { detail: 0 }); // keyboard "click"
    await flush();
    expect(set).not.toHaveBeenCalled();
    fireEvent.click(release(), { detail: 1 });
    await flush();
    expect(set).toHaveBeenCalledWith('c:\\proj', 'autonomo_total', true);
    expect(screen.queryByRole('group', { name: 'Aviso de risco' })).toBeNull();
  });

  it('following an "autônomo total" default is a raise too', async () => {
    const { set } = setup({ global: 'autonomo_total', projects: { 'c:\\proj': 'perguntar' } });
    fireEvent.change(ofProject(), { target: { value: '' } });
    expect(set).not.toHaveBeenCalled();
    fireEvent.click(release(), { detail: 1 });
    await flush();
    expect(set).toHaveBeenCalledWith('c:\\proj', null, true);
  });

  it('raising a nested project that follows the default warns when a stricter outer project caps it (final review I1)', async () => {
    const outer = { root: '/w/b', displayRoot: '/w/b', realRoot: '/w/b', name: 'b', createdAt: 1 };
    const inner = { root: '/w/b/a', displayRoot: '/w/b/a', realRoot: '/w/b/a', name: 'a', createdAt: 2 };
    const set = vi.fn(async (): Promise<AutonomyState> => ({ global: 'autonomo_total', projects: { '/w/b': 'perguntar' } }));
    const autonomy: AutonomyState = { global: 'autonomo_total', projects: { '/w/b': 'perguntar' } };
    render(<AutonomyDialog state={{ ...initialState, conn: 'open', projects: [outer, inner], autonomy }} actions={{ set, setMission: vi.fn(), setDecider: vi.fn(), setVoiceRisk: vi.fn() }} onClose={vi.fn()} trustedOnly={false} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Nível de a' }), { target: { value: 'autonomo_total' } });
    expect(set).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'Aviso de risco' })).toBeTruthy();
    fireEvent.click(release(), { detail: 1 });
    await flush();
    expect(set).toHaveBeenCalledWith('/w/b/a', 'autonomo_total', true);
  });

  it("a pushed change of the pending scope's level drops the warning; a change elsewhere keeps it (final review minor)", () => {
    const set = vi.fn(async (): Promise<AutonomyState> => ({ global: 'perguntar', projects: {} }));
    const view = (autonomy: AutonomyState) => <AutonomyDialog state={st(autonomy)} actions={{ set, setMission: vi.fn(), setDecider: vi.fn(), setVoiceRisk: vi.fn() }} onClose={vi.fn()} trustedOnly={false} />;
    const { rerender } = render(view({ global: 'perguntar', projects: {} }));
    fireEvent.change(ofProject(), { target: { value: 'autonomo_total' } });
    expect(screen.getByRole('group', { name: 'Aviso de risco' })).toBeTruthy();
    rerender(view({ global: 'perguntar', projects: { 'c:\\outro': 'planejar' } }));
    expect(screen.getByRole('group', { name: 'Aviso de risco' })).toBeTruthy();
    rerender(view({ global: 'perguntar', projects: { 'c:\\proj': 'automatico' } }));
    expect(screen.queryByRole('group', { name: 'Aviso de risco' })).toBeNull();
    // the update itself cleared it: going back does not bring the old warning back
    rerender(view({ global: 'perguntar', projects: {} }));
    expect(screen.queryByRole('group', { name: 'Aviso de risco' })).toBeNull();
    expect(set).not.toHaveBeenCalled();
  });

  it('cancelling the warning sends nothing; a refusal from the daemon (or the native dialog) is shown', async () => {
    const set = vi.fn(async () => {
      throw new Error('liberação do nível “Autônomo total” cancelada');
    });
    setup({ global: 'perguntar', projects: {} }, set);
    fireEvent.click(card('Autônomo total'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByRole('group', { name: 'Aviso de risco' })).toBeNull();
    expect(set).not.toHaveBeenCalled();
    fireEvent.click(card('Autônomo total'));
    fireEvent.click(release(), { detail: 1 });
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('cancelada');
  });

  it('the risk warning states what still runs without confirmation and that subfolder sessions take the more restrictive level', () => {
    expect(RISK_TEXT).toContain('scripts do projeto rodam sem confirmação');
    expect(RISK_TEXT).toContain('codex e hermes');
    expect(RISK_TEXT).toContain('subpasta');
    expect(RISK_TEXT).toContain('nível mais restritivo entre o do projeto e o padrão global');
    expect(RISK_TEXT).toContain('para sem perguntar as sessões que você criou');
    expect(RISK_TEXT).toContain('sessões fora de qualquer projeto registrado nunca passam de Perguntar');
  });

  it('the fixed locks state the project-rules exception (final review minors)', () => {
    expect(LOCKS_TEXT).toContain('sempre pedem confirmação (abaixo de Autônomo total, exceto comandos que você liberou nas Regras do projeto)');
  });

  it('a change in flight disables every select and both warning buttons; a refusal leaves the selects at the daemon value, sanitized', async () => {
    let reject: (e: Error) => void = () => {};
    const set = vi.fn(() => new Promise<AutonomyState>((_, rj) => (reject = rj)));
    setup({ global: 'perguntar', projects: {} }, set);
    fireEvent.click(card('Autônomo total'));
    fireEvent.click(release(), { detail: 1 });
    await flush();
    expect((ofProject() as HTMLSelectElement).disabled).toBe(true);
    expect((release() as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Cancelar' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(release(), { detail: 1 });
    expect(set).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error('recusado\u001b[31m\u202e' + 'x'.repeat(400))));
    await flush();
    const alert = screen.getByRole('alert').textContent ?? '';
    expect(alert).toContain('recusado');
    expect(alert).not.toMatch(/[\u001b\u202e]/);
    expect(alert.length).toBeLessThanOrEqual(300);
    expect(pressed()).toEqual(['Perguntar']);
    expect(cards().map((c) => c.disabled)).toEqual([false, false, false, false]);
  });

  it('project rows are labelled by name, never the path; colliding names get the folder name', () => {
    const other = { root: 'd:\\outro\\jarbas', displayRoot: 'D:\\Outro\\Jarbas2', realRoot: 'D:\\Outro\\Jarbas2', name: 'jarbas', createdAt: 2 };
    render(
      <AutonomyDialog
        state={{ ...initialState, conn: 'open', projects: [project, other], autonomy: { global: 'perguntar', projects: {} } }}
        actions={{ set: vi.fn(), setMission: vi.fn(), setDecider: vi.fn(), setVoiceRisk: vi.fn() }}
        onClose={vi.fn()}
        trustedOnly={false}
      />,
    );
    expect(screen.getByRole('combobox', { name: 'Nível de jarbas (Proj)' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Nível de jarbas (Jarbas2)' })).toBeTruthy();
    for (const c of screen.getAllByRole('combobox')) expect(c.getAttribute('aria-label') ?? '').not.toContain('\\');
  });

  it('says it is loading before the daemon reported the levels', () => {
    setup(undefined);
    expect(screen.getByText('carregando…')).toBeTruthy();
  });
});

describe('AutonomyDialog: Aprovação por missão', () => {
  const sw = () => screen.getByRole('switch', { name: 'Aprovação por missão em jarbas' }) as HTMLInputElement;
  function mission(autonomy: AutonomyState, setMission: AutonomyActions['setMission'] = vi.fn(async () => autonomy)) {
    render(<AutonomyDialog state={st(autonomy)} actions={{ set: vi.fn(), setMission, setDecider: vi.fn(), setVoiceRisk: vi.fn() }} onClose={vi.fn()} trustedOnly={false} />);
    return setMission;
  }

  it('is off by default, explained, and turned on only by a real mouse click', async () => {
    const setMission = mission({ global: 'perguntar', projects: {} });
    expect(sw().checked).toBe(false);
    expect(screen.getByRole('dialog').textContent).toContain(MISSION_TEXT);
    expect(screen.getByRole('dialog').textContent).toContain(MISSION_CODEX_TEXT);
    fireEvent.click(sw(), { detail: 0 }); // keyboard "click"
    await flush();
    expect(setMission).not.toHaveBeenCalled();
    expect(sw().checked).toBe(false);
    fireEvent.click(sw(), { detail: 1 });
    await flush();
    expect(setMission).toHaveBeenCalledExactlyOnceWith('c:\\proj', true);
    // the switch shows what the daemon reports, not the click
    expect(sw().checked).toBe(false);
  });

  it('shows what the daemon reports and turns off with any click; a refusal is shown', async () => {
    const setMission = mission(
      { global: 'perguntar', projects: {}, mission: ['c:\\proj'] },
      vi.fn(async (): Promise<AutonomyState> => {
        throw new Error('projeto não registrado');
      }),
    );
    expect(sw().checked).toBe(true);
    fireEvent.click(sw(), { detail: 0 });
    await flush();
    expect(setMission).toHaveBeenCalledExactlyOnceWith('c:\\proj', false);
    expect(screen.getByRole('alert').textContent).toContain('projeto não registrado');
  });

  it('is disabled with the reason when the project is in Planejar', () => {
    const setMission = mission({ global: 'planejar', projects: {} });
    expect(sw().disabled).toBe(true);
    expect(screen.getByRole('dialog').textContent).toContain(MISSION_PLANNING);
    fireEvent.click(sw(), { detail: 1 });
    expect(setMission).not.toHaveBeenCalled();
  });
});

describe('AutonomyDialog: a voz em pedido destrutivo', () => {
  const name = 'Aceitar minha voz também em pedido destrutivo';
  function view(autonomy: AutonomyState, trustedOnly: boolean) {
    const setVoiceRisk = vi.fn(async () => autonomy);
    render(<AutonomyDialog state={st(autonomy)} actions={{ set: vi.fn(), setMission: vi.fn(), setDecider: vi.fn(), setVoiceRisk }} onClose={vi.fn()} trustedOnly={trustedOnly} />);
    return setVoiceRisk;
  }

  it('is off by default and a single mouse click turns it on; Enter and Space do not', () => {
    const setVoiceRisk = view({ global: 'perguntar', projects: {} }, false);
    const box = screen.getByRole('switch', { name }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box, { detail: 0 });
    expect(setVoiceRisk).not.toHaveBeenCalled();
    fireEvent.click(box, { detail: 1 });
    expect(setVoiceRisk).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('a synthetic click never turns it on', () => {
    const setVoiceRisk = view({ global: 'perguntar', projects: {} }, true);
    fireEvent.click(screen.getByRole('switch', { name }), { detail: 1 });
    expect(setVoiceRisk).not.toHaveBeenCalled();
  });

  it('turning it off is free', () => {
    const setVoiceRisk = view({ global: 'perguntar', projects: {}, voiceRisk: true }, true);
    fireEvent.click(screen.getByRole('switch', { name }), { detail: 0 });
    expect(setVoiceRisk).toHaveBeenCalledExactlyOnceWith(false);
  });
});
