// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComposeActions } from '../../src/renderer/commands/compose';
import { TRY_NOW } from '../../src/renderer/commands/model';
import { FirstRunDialog, NAME_LABEL } from '../../src/renderer/dialogs/FirstRun';
import type { ExternalActions } from '../../src/renderer/external/actions';
import type { OnboardingActions } from '../../src/renderer/first-run/actions';
import { TRY_NOTE_BOX, TRY_NOTE_CLIPBOARD, TRY_SEE_ALL, TRY_TITLE, greeting, greetingName, stepProgress } from '../../src/renderer/first-run/model';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const ui = (firstRun: UiState['firstRun']): UiState => ({ ...initialState, conn: 'open', ...(firstRun ? { firstRun } : {}) });
function mount(opts: { firstRun?: UiState['firstRun']; compose?: ComposeActions; commands?: boolean } = {}) {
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
  const onOpenCommands = vi.fn();
  const view = (trustedOnly: boolean) => (
    <FirstRunDialog
      state={ui(opts.firstRun ?? 'pending')}
      onboarding={onboarding}
      external={external}
      onClose={onClose}
      trustedOnly={trustedOnly}
      {...(opts.compose ? { compose: opts.compose } : {})}
      {...(opts.commands === false ? {} : { onOpenCommands })}
    />
  );
  const r = render(view(false));
  return { onboarding, onClose, onOpenCommands, trust: () => r.rerender(view(true)) };
}
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
const current = () => screen.getByRole('listitem', { current: 'step' }).textContent ?? '';
const next = async () => {
  click(screen.queryByRole('button', { name: 'Avançar' }) ?? screen.getByRole('button', { name: 'Seguir' }));
  await act(async () => {});
};
const toDone = async () => {
  for (let i = 0; i < 9 && !screen.queryByRole('button', { name: 'Concluir' }); i++) await next();
};
const fakeCompose = (mode: ComposeActions['mode']): ComposeActions & { use: ReturnType<typeof vi.fn> } => ({ mode, use: vi.fn(async () => true) });

describe('Primeiros passos: the layout', () => {
  it('has a rail of numbered steps, a progress bar and a title for the step shown', async () => {
    mount();
    const rail = screen.getByRole('list', { name: 'Passos' });
    expect(within(rail).getAllByRole('listitem')).toHaveLength(7);
    const bar = screen.getByRole('progressbar', { name: 'Progresso' });
    expect(bar.getAttribute('aria-valuenow')).toBe('1');
    expect(bar.getAttribute('aria-valuemax')).toBe('7');
    expect(screen.getByRole('heading', { level: 3 }).textContent).toBe('Boas-vindas');
    expect(screen.getByText('Passo 1 de 7')).toBeTruthy();
    await next();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('2');
    expect(screen.getByRole('heading', { level: 3 }).textContent).toBe('Contas');
  });

  it('done steps show a check and go back when clicked; the current and the coming steps are not buttons', async () => {
    mount();
    await next();
    await next();
    expect(current()).toContain('Sessões');
    const rail = screen.getByRole('list', { name: 'Passos' });
    expect(within(rail).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Voltar ao passo Boas-vindas', 'Voltar ao passo Contas']);
    expect(within(rail).getAllByRole('button')[0]!.textContent).toContain('✓');
    click(screen.getByRole('button', { name: 'Voltar ao passo Boas-vindas' }));
    expect(current()).toContain('Boas-vindas');
    expect(within(rail).queryAllByRole('button')).toHaveLength(0);
  });

  it('the footer keeps its buttons and labels', async () => {
    mount();
    expect(screen.getByRole('button', { name: 'Pular' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Voltar' })).toBeNull();
    await next();
    expect(screen.getByRole('button', { name: 'Voltar' })).toBeTruthy();
    await toDone();
    expect(screen.getByRole('button', { name: 'Concluir' })).toBeTruthy();
  });

  it('progress and greeting are pure: the fraction is clamped, the name is one trimmed line of at most 40 characters', () => {
    expect(stepProgress(0, 7)).toBeCloseTo(1 / 7);
    expect(stepProgress(6, 7)).toBe(1);
    expect(stepProgress(0, 0)).toBe(0);
    expect(greeting('  Ana   Maria\n')).toBe('Prazer, Ana Maria.');
    expect(greeting('   ')).toBe('Digite o seu nome e eu me apresento.');
    expect(greetingName('x'.repeat(100))).toHaveLength(40);
  });
});

describe('Primeiros passos: Boas-vindas', () => {
  it('greets the name as it is typed, as plain text, and an untouched field only invites to type', () => {
    mount();
    expect(screen.getByText('Digite o seu nome e eu me apresento.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(NAME_LABEL), { target: { value: 'Ana' } });
    expect(screen.getByText('Prazer, Ana.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(NAME_LABEL), { target: { value: '<b>Zé</b>' } });
    expect(screen.getByText('Prazer, <b>Zé</b>.')).toBeTruthy();
    expect(document.querySelector('.jfr-greeting b')).toBeNull();
  });

  it('shows the three promises as cards, each in full', () => {
    mount();
    const cards = document.querySelectorAll('.jfr-cards > li');
    expect(cards).toHaveLength(3);
    expect([...cards].map((c) => c.querySelector('.jfr-kicker')?.textContent)).toEqual(['Maestro', 'Risco', 'Privacidade']);
    expect(cards[2]!.textContent).toContain('Não guardo senha, token nem chave das suas ferramentas');
  });
});

describe('Primeiros passos: Experimente agora', () => {
  it('offers the four example requests and the way to see them all', async () => {
    mount({ compose: fakeCompose('box') });
    await toDone();
    const section = screen.getByRole('region', { name: TRY_TITLE });
    expect(within(section).getAllByRole('button').map((b) => b.textContent)).toEqual([...TRY_NOW.map((e) => e.texto), TRY_SEE_ALL]);
    expect(within(section).getByText(TRY_NOTE_BOX)).toBeTruthy();
  });

  it('a request puts its text in the message box (never sends it), concludes the tutorial and closes', async () => {
    const compose = fakeCompose('box');
    const t = mount({ compose });
    await toDone();
    click(screen.getByRole('button', { name: TRY_NOW[0]!.texto }));
    expect(compose.use).toHaveBeenCalledExactlyOnceWith(TRY_NOW[0]!.texto);
    expect(t.onboarding.firstRun).toHaveBeenCalledExactlyOnceWith('complete');
    expect(t.onClose).toHaveBeenCalledTimes(1);
  });

  it('with no message box (system mode) it copies, stays open and says so', async () => {
    const compose = fakeCompose('clipboard');
    const t = mount({ compose });
    await toDone();
    expect(screen.getByText(TRY_NOTE_CLIPBOARD)).toBeTruthy();
    click(screen.getByRole('button', { name: TRY_NOW[1]!.texto }));
    await act(async () => {});
    expect(compose.use).toHaveBeenCalledWith(TRY_NOW[1]!.texto);
    expect(t.onClose).not.toHaveBeenCalled();
    expect(t.onboarding.firstRun).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('Copiado');
  });

  it('"Ver tudo o que dá para pedir" concludes the tutorial and opens O que pedir', async () => {
    const t = mount({ compose: fakeCompose('box') });
    await toDone();
    click(screen.getByRole('button', { name: TRY_SEE_ALL }));
    expect(t.onboarding.firstRun).toHaveBeenCalledExactlyOnceWith('complete');
    expect(t.onClose).toHaveBeenCalledTimes(1);
    expect(t.onOpenCommands).toHaveBeenCalledTimes(1);
  });

  it('without a host for O que pedir the button is not shown', async () => {
    mount({ commands: false });
    await toDone();
    expect(screen.queryByRole('button', { name: TRY_SEE_ALL })).toBeNull();
  });

  it('a synthetic click (not trusted) does nothing: no hand-over, no conclusion, no opening', async () => {
    const compose = fakeCompose('box');
    const t = mount({ compose });
    await toDone();
    t.trust(); // the walk needed synthetic clicks; from here on only a browser-made activation counts
    click(screen.getByRole('button', { name: TRY_NOW[0]!.texto }));
    click(screen.getByRole('button', { name: TRY_SEE_ALL }));
    expect(compose.use).not.toHaveBeenCalled();
    expect(t.onboarding.firstRun).not.toHaveBeenCalled();
    expect(t.onClose).not.toHaveBeenCalled();
    expect(t.onOpenCommands).not.toHaveBeenCalled();
  });
});
