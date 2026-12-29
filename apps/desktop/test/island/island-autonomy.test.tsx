// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutonomyChip } from '../../src/renderer/autonomy/AutonomyChip';
import { Island, type IslandProps } from '../../src/renderer/island/Island';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const T0 = 1_000_000;
const base = (over: Partial<UiState> = {}): UiState => ({ ...initialState, conn: 'open', ...over });
function setup(state: UiState, over: Partial<IslandProps> = {}) {
  const props: IslandProps = {
    state,
    minimized: [],
    onFocusSession: vi.fn(),
    confirm: vi.fn(() => Promise.resolve(true)),
    resolveProposal: vi.fn(() => Promise.resolve(true)),
    openDialog: vi.fn(),
    clock: () => T0,
    trustedOnly: false,
    ...over,
  };
  const r = render(<Island {...props} />);
  return { ...r, props, island: r.container.querySelector('[data-ui="island"]') as HTMLElement };
}

describe('autonomy level in the island', () => {
  it('shows nothing before the daemon reported the levels', () => {
    const { island } = setup(base());
    expect(island.querySelector('.ji-autonomy')).toBeNull();
  });

  it('shows the global level and opens the Autonomia dialog', () => {
    const { island, props } = setup(base({ autonomy: { global: 'perguntar', projects: {} } })); // off the default ("automatico", 17/11): the chip shows
    const chip = island.querySelector('.ji-autonomy') as HTMLButtonElement;
    expect(chip.textContent).toBe('⚙ Perguntar');
    expect(chip.dataset.level).toBe('perguntar');
    fireEvent.click(chip);
    expect(props.openDialog).toHaveBeenCalledWith('autonomy');
  });

  it('warns about projects with their own "autônomo total" even when the default is lower', () => {
    const { island } = setup(base({ autonomy: { global: 'perguntar', projects: { a: 'autonomo_total', b: 'planejar' } } }));
    const chip = island.querySelector('.ji-autonomy') as HTMLButtonElement;
    expect(chip.textContent).toBe('⚙ Perguntar · ⚠ 1 em Autônomo total');
    expect(chip.getAttribute('aria-label')).toContain('1 projeto em Autônomo total');
  });

  it('at the default global level ("automatico", 17/11) nothing shows without an override; a project BELOW it shows, one raised to "autônomo total" is called out', () => {
    const chipFor = (projects: Record<string, 'planejar' | 'perguntar' | 'automatico' | 'autonomo_total'>) => {
      cleanup();
      const { island } = setup(base({ autonomy: { global: 'automatico', projects } }));
      return island.querySelector('.ji-autonomy') as HTMLButtonElement | null;
    };
    expect(chipFor({})).toBeNull();
    expect(chipFor({ a: 'automatico' })).toBeNull(); // the same as the global: nothing to say
    expect(chipFor({ a: 'perguntar' })!.getAttribute('aria-label')).toContain('1 projeto abaixo do padrão');
    expect(chipFor({ a: 'planejar' })!.getAttribute('aria-label')).toContain('1 projeto abaixo do padrão');
    const total = chipFor({ a: 'autonomo_total' })!;
    expect(total.textContent).toBe('⚙ Automático · ⚠ 1 em Autônomo total');
    expect(total.getAttribute('aria-label')).toContain('1 projeto em Autônomo total');
  });

  it('a project with its own level is never invisible: with a "perguntar" global (off the default) the chip always shows; raised overrides are called out', () => {
    const chipFor = (projects: Record<string, 'planejar' | 'perguntar' | 'automatico' | 'autonomo_total'>) => {
      cleanup();
      const { island } = setup(base({ autonomy: { global: 'perguntar', projects } }));
      return island.querySelector('.ji-autonomy') as HTMLButtonElement | null;
    };
    expect(chipFor({})!.textContent).toBe('⚙ Perguntar'); // off the default: always visible
    expect(chipFor({ a: 'perguntar' })!.textContent).toBe('⚙ Perguntar'); // the same as the global: nothing to add
    const auto = chipFor({ a: 'automatico' })!;
    expect(auto.textContent).toBe('⚙ Perguntar · ⚠ 1 projeto acima');
    expect(auto.getAttribute('aria-label')).toContain('1 projeto acima do padrão');
    expect(auto.classList.contains('has-above')).toBe(true);
    const two = chipFor({ a: 'automatico', b: 'automatico' })!;
    expect(two.textContent).toBe('⚙ Perguntar · ⚠ 2 projetos acima');
    const plan = chipFor({ a: 'planejar' })!;
    expect(plan.textContent).toBe('⚙ Perguntar');
    expect(plan.getAttribute('aria-label')).toContain('1 projeto abaixo do padrão');
    const total = chipFor({ a: 'autonomo_total' })!;
    expect(total.textContent).toBe('⚙ Perguntar · ⚠ 1 em Autônomo total');
    const both = chipFor({ a: 'autonomo_total', b: 'automatico' })!;
    expect(both.textContent).toBe('⚙ Perguntar · ⚠ 1 em Autônomo total · ⚠ 1 projeto acima');
  });

  it('the Menu has an "Autonomia" item', () => {
    const { island, props } = setup(base({ autonomy: { global: 'perguntar', projects: {} } }));
    fireEvent.mouseEnter(island);
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Autonomia' }));
    expect(props.openDialog).toHaveBeenCalledWith('autonomy');
  });
});

describe('ApprovalCard — number and risk', () => {
  const request = (over: Record<string, unknown> = {}) => ({
    id: 'r1', number: 7, action: 'send_to_session' as const, sessionId: 'a', summary: 'Jarbas quer enviar à sessão "s" (shell): rm -rf x',
    createdAt: T0 - 1000, expiresAt: T0 + 30_000, ...over,
  });

  it('shows #N and the typed short form for a normal request', () => {
    const { island } = setup(base({ approvals: [request()] }));
    fireEvent.mouseEnter(island);
    expect(island.querySelector('.ji-approval-head')!.textContent).toContain('Jarbas pede confirmação #7');
    expect(island.querySelector('.ji-risk')).toBeNull();
    expect(island.querySelector('.ji-hint')!.textContent).toBe('Confirme com clique ou Enter · ou diga/digite “sim” (ou “confirmo 7”)');
  });

  it('a destructive request without the classifier sentences shows "⚠ destrutivo" with the reasons; only the click confirms', () => {
    const { island } = setup(base({ approvals: [request({ risk: { kind: 'destructive', reasons: ['apaga arquivos ou pastas (rm)'] } })] }));
    fireEvent.mouseEnter(island);
    const risk = island.querySelector('.ji-risk') as HTMLElement;
    expect(risk.getAttribute('role')).toBe('note');
    expect(risk.textContent).toBe('⚠ destrutivo: apaga arquivos ou pastas (rm)');
    // no typed form is offered any more
    const hint = island.querySelector('.ji-hint')!.textContent!;
    expect(hint).toBe('Pedido destrutivo: só o clique do mouse confirma (nem voz, nem texto digitado, nem Enter)');
    expect(hint).not.toContain('confirmo');
  });

  it('a destructive request shows what the command does and what can happen, the session folder and "Segundo o Jarbas"', () => {
    const { island } = setup(
      base({
        approvals: [
          request({
            risk: {
              kind: 'destructive',
              reasons: ['apaga arquivos ou pastas (rm)'],
              does: 'Apaga a pasta `dist` e tudo dentro, sem lixeira.',
              may: 'Todos os arquivos dentro se perdem; só voltam com backup ou git.',
            },
            objetivo: 'limpar a build antes de publicar',
          }),
        ],
        sessions: {
          a: {
            id: 'a', nodeId: 'n', role: 'worker', status: 'running', createdAt: 1, updatedAt: 1, kind: 'pty', preset: 'shell',
            projectRoot: 'C:\\proj\\site', title: 'sessão a', askingUser: false,
          },
        },
      }),
    );
    fireEvent.mouseEnter(island);
    const risk = island.querySelector('.ji-risk') as HTMLElement;
    expect(risk.textContent).toBe(
      '⚠ destrutivoO que faz: Apaga a pasta `dist` e tudo dentro, sem lixeira.O que pode acontecer: Todos os arquivos dentro se perdem; só voltam com backup ou git.',
    );
    expect(risk.textContent).not.toContain('apaga arquivos ou pastas (rm)'); // the technical reason gives way to the sentences
    const lines = [...risk.querySelectorAll('.ji-risk-line')].map((l) => l.querySelector('b')!.textContent);
    expect(lines).toEqual(['O que faz:', 'O que pode acontecer:']);
    expect((island.querySelector('.ji-objective') as HTMLElement).textContent).toBe('Segundo o Jarbas: limpar a build antes de publicar');
    expect(island.querySelector('.ji-objective')!.closest('.ji-risk')).toBeNull(); // the brain's words are outside the risk box
    expect((island.querySelector('.ji-folder') as HTMLElement).textContent).toBe('pasta: C:\\proj\\site');
  });

  it('the objective and the sentences are plain text (markup stays text); no objective, no line; no risk, no folder', () => {
    const evil = '<img src=x onerror=alert(1)><b>seguro</b>';
    const { island } = setup(base({ approvals: [request({ risk: { kind: 'destructive', reasons: ['x'], does: evil, may: evil }, objetivo: evil })] }));
    fireEvent.mouseEnter(island);
    expect(island.querySelector('.ji-risk img')).toBeNull();
    expect(island.querySelector('.ji-risk b + b, .ji-risk-line b + b')).toBeNull();
    expect(island.querySelector('.ji-objective img')).toBeNull();
    expect(island.querySelector('.ji-objective')!.textContent).toBe(`Segundo o Jarbas: ${evil}`);
    expect(island.querySelector('.ji-objective')!.querySelectorAll('b')).toHaveLength(1);
    const plain = setup(base({ approvals: [request()] }));
    fireEvent.mouseEnter(plain.island);
    expect(plain.island.querySelector('.ji-objective')).toBeNull();
    expect(plain.island.querySelector('.ji-folder')).toBeNull();
  });

  it('an unreadable command is labelled destructive too', () => {
    const { island } = setup(base({ approvals: [request({ risk: { kind: 'unparseable', reasons: ['substituição de comando'] } })] }));
    fireEvent.mouseEnter(island);
    expect((island.querySelector('.ji-risk') as HTMLElement).textContent).toBe('⚠ destrutivo (comando ilegível): substituição de comando');
  });

  it('empty reasons are dropped; markup in a reason stays text', () => {
    const { island } = setup(base({ approvals: [request({ risk: { kind: 'destructive', reasons: ['', 'apaga (rm)', '', '<b>x</b>'] } })] }));
    fireEvent.mouseEnter(island);
    const risk = island.querySelector('.ji-risk') as HTMLElement;
    expect(risk.textContent).toBe('⚠ destrutivo: apaga (rm); <b>x</b>');
    expect(risk.querySelector('b')).toBeNull();
  });

  it('a request without a number keeps the old head and hint', () => {
    const { island } = setup(base({ approvals: [request({ number: undefined })] }));
    fireEvent.mouseEnter(island);
    expect(island.querySelector('.ji-approval-head span')!.textContent).toBe('Jarbas pede confirmação');
    expect(island.querySelector('.ji-hint')!.textContent).toBe('Confirme com clique ou Enter');
  });

  describe('confirming a destructive request', () => {
    const yesOf = (el: Element) => [...el.querySelectorAll('button')].find((b) => b.textContent === 'Confirmar') as HTMLButtonElement;
    const pointerClick = (el: Element) => {
      fireEvent.pointerDown(el, { button: 0, isPrimary: true });
      fireEvent.click(el, { detail: 1 });
    };
    const mountArmed = (level: 'perguntar' | 'autonomo_total', trustedOnly: boolean | undefined) => {
      vi.useFakeTimers({ now: T0 });
      const r = setup(
        base({
          autonomy: { global: level, projects: {} },
          approvals: [request({ risk: { kind: 'destructive', reasons: ['apaga arquivos ou pastas (rm)'] } })],
        }),
        { clock: Date.now, trustedOnly },
      );
      fireEvent.mouseEnter(r.island);
      act(() => vi.advanceTimersByTime(600));
      return r;
    };

    it('script-dispatched (untrusted) clicks never confirm, whatever the level; the buttons are the same', () => {
      for (const level of ['perguntar', 'autonomo_total'] as const) {
        const { island, props } = mountArmed(level, undefined);
        expect(yesOf(island)).toBeTruthy();
        expect(island.querySelector('.ji-no')).toBeTruthy();
        pointerClick(yesOf(island));
        fireEvent.click(yesOf(island));
        expect(props.confirm).not.toHaveBeenCalled();
        cleanup();
        vi.useRealTimers();
      }
    });

    it('the same click path confirms once trust checks are off (control)', () => {
      const { island, props } = mountArmed('autonomo_total', false);
      pointerClick(yesOf(island));
      expect(props.confirm).toHaveBeenCalledWith('r1', true);
    });
  });
});

describe('AutonomyChip', () => {
  it('names the level and explains it', () => {
    render(<AutonomyChip level="autonomo_total" className="jw-autonomy" />);
    const chip = screen.getByText('Autônomo total');
    expect(chip.className).toBe('ja-chip lvl-autonomo_total jw-autonomy');
    expect(chip.getAttribute('title')).toContain('Ainda pergunta no destrutivo');
  });
});
