// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { PermissionCard } from '@jarbas/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';
import { Island, type IslandProps } from '../../src/renderer/island/Island';
import { permissionActions } from '../../src/renderer/permission/actions';
import { PermissionCardView } from '../../src/renderer/island/PermissionCardView';
import { createRpc } from '../../src/renderer/rpc';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = 1_000_000;
const card = (over: Partial<PermissionCard> = {}): PermissionCard => ({
  id: 'c1',
  number: 7,
  sessionId: 's1',
  tool: 'Bash',
  summary: 'pnpm test --filter api',
  style: 'balanced',
  createdAt: T0 - 1000,
  expiresAt: T0 + 90_000,
  learn: {
    exact: { kind: 'command_exact', label: 'pnpm test --filter api' },
    prefix: { kind: 'command_prefix', label: 'pnpm test (com argumentos simples)' },
  },
  ...over,
});
const risky = (over: Partial<PermissionCard> = {}): PermissionCard => {
  const { learn: _gone, ...base } = card();
  return { ...base, summary: 'rm -rf build', risk: { kind: 'destructive', reasons: ['rm'], does: 'Apaga a pasta build.', may: 'Perde arquivos.' }, ...over };
};

const pointerClick = (el: Element) => {
  fireEvent.pointerDown(el, { button: 0, isPrimary: true });
  fireEvent.click(el, { detail: 1 });
};
const arm = () => act(() => vi.advanceTimersByTime(600));
const buttons = (root: Element) => [...root.querySelectorAll('button')].map((b) => b.textContent);
const btn = (root: Element, label: string | RegExp) =>
  [...root.querySelectorAll('button')].find((b) => (typeof label === 'string' ? b.textContent === label : label.test(b.textContent ?? ''))) as HTMLButtonElement;

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function view(c: PermissionCard, over: Partial<Parameters<typeof PermissionCardView>[0]> = {}) {
  const onDecide = vi.fn();
  const r = render(
    <PermissionCardView card={c} phase="pending" sessionFolder="C:\proj" now={T0} clock={Date.now} busy={false} onDecide={onDecide} layoutEpoch="e" trustedOnly={false} {...over} />,
  );
  return { ...r, onDecide, root: r.container.querySelector('.ji-approval') as HTMLElement };
}

describe('PermissionCardView', () => {
  it.each([
    ['claude', 'Claude'],
    [undefined, 'Claude'],
    ['codex', 'Codex'],
    ['antigravity', 'Gemini (Antigravity)'],
    ['opencode', 'OpenCode'],
    ['gemini', 'Agente'],
    ['shell', 'Agente'],
  ])('a card of preset %s speaks for %s, never wrongly for Claude', (preset, name) => {
    const { root } = view(card(), { preset });
    expect(root.getAttribute('aria-label')).toBe(`${name} pede permissão`);
  });

  it('balanced style, ordinary request: Permitir uma vez, Sempre neste projeto, Sempre "prefixo" and Recusar', () => {
    const { root } = view(card());
    expect(buttons(root)).toEqual(['Permitir uma vez', 'Sempre neste projeto', 'Sempre “pnpm test (com argumentos simples)”', 'Recusar']);
    expect(root.textContent).toContain('Comando vindo da sessão (não verificado)');
    expect(root.textContent).toContain('#7');
  });

  it('without a prefix offer there are three buttons', () => {
    const { root } = view(card({ learn: { exact: { kind: 'command_exact', label: 'pnpm test --filter api' } } }));
    expect(buttons(root)).toEqual(['Permitir uma vez', 'Sempre neste projeto', 'Recusar']);
  });

  it('"Eu decido": only Permitir uma vez and Recusar (even if a learn offer came along)', () => {
    const { root } = view(card({ style: 'decide' }));
    expect(buttons(root)).toEqual(['Permitir uma vez', 'Recusar']);
  });

  it('a request with risk: only Permitir uma vez and Recusar, the destructive note and the click-only hint', () => {
    const { root } = view(risky({ style: 'auto', learn: { exact: { kind: 'command_exact', label: 'rm -rf build' } } }));
    expect(buttons(root)).toEqual(['Permitir uma vez', 'Recusar']);
    expect(root.textContent).toContain('⚠ destrutivo');
    expect(root.textContent).toContain('Apaga a pasta build.');
    expect(root.textContent).toContain('Pedido destrutivo: só o clique do mouse confirma');
    expect(root.textContent).not.toMatch(/confirmo 7/);
  });

  it('shows invisible and control characters as ⟨U+XXXX⟩, line by line, and never as markup', () => {
    const { root } = view(card({ summary: 'pnpm test\u202e && x\u200b\nsegunda <img src=x onerror="alert(1)"> linha\r' }));
    const code = root.querySelector('.ji-code')!;
    expect(code.textContent).toContain('⟨U+202E⟩');
    expect(code.textContent).toContain('⟨U+200B⟩');
    expect(code.textContent).toContain('⟨U+000D⟩');
    expect(code.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(code.querySelector('img')).toBeNull();
    expect([...code.querySelectorAll('.ji-code-line')].map((l) => l.textContent?.slice(0, 2))).toEqual(['│ ', '│ ']);
  });

  it('the labels of the learn offers are shown as text too', () => {
    const { root } = view(card({ learn: { exact: { kind: 'command_exact', label: 'a\u202eb' } } }));
    expect(root.textContent).toContain('a⟨U+202E⟩b');
  });

  it('without risk, Permitir uma vez needs no arming and Enter works; the "Sempre" buttons that store a rule keep the arming', () => {
    const { root, onDecide } = view(card());
    pointerClick(btn(root, 'Permitir uma vez')); // right away
    expect(onDecide).toHaveBeenLastCalledWith('once');
    fireEvent.click(btn(root, 'Permitir uma vez'), { detail: 0 }); // keyboard
    expect(onDecide).toHaveBeenCalledTimes(2);
    pointerClick(btn(root, 'Sempre neste projeto')); // too early for a rule
    expect(onDecide).toHaveBeenCalledTimes(2);
    expect(root.textContent).toContain('diga/digite “sim”');
  });

  it('every button that allows needs a real mouse click after the arming time on a request with risk; Recusar is free', () => {
    const { root, onDecide } = view(risky());
    // too early: the first 400 ms after it appeared
    pointerClick(btn(root, 'Permitir uma vez'));
    expect(onDecide).not.toHaveBeenCalled();
    arm();
    // a keyboard "click" (detail 0) never counts
    fireEvent.click(btn(root, 'Permitir uma vez'), { detail: 0 });
    expect(onDecide).not.toHaveBeenCalled();
    pointerClick(btn(root, 'Permitir uma vez'));
    expect(onDecide).toHaveBeenLastCalledWith('once');
    fireEvent.click(btn(root, 'Recusar'));
    expect(onDecide).toHaveBeenLastCalledWith('deny');
    expect(onDecide).toHaveBeenCalledTimes(2);
  });

  it('the "Sempre" buttons need the real mouse click after the arming time', () => {
    const { root, onDecide } = view(card());
    arm();
    fireEvent.click(btn(root, 'Sempre neste projeto'), { detail: 0 });
    expect(onDecide).not.toHaveBeenCalled();
    pointerClick(btn(root, 'Sempre neste projeto'));
    expect(onDecide).toHaveBeenLastCalledWith('always_exact');
    pointerClick(btn(root, /^Sempre “/));
    expect(onDecide).toHaveBeenLastCalledWith('always_prefix');
  });

  it('untrusted events (script-made clicks) never allow when trustedOnly is on', () => {
    const { root, onDecide } = view(card(), { trustedOnly: true });
    arm();
    pointerClick(btn(root, 'Permitir uma vez'));
    pointerClick(btn(root, 'Sempre neste projeto'));
    expect(onDecide).not.toHaveBeenCalled();
  });

  it('a resolved card shows the outcome and no buttons', () => {
    const { root } = view(card(), { phase: 'allow' });
    expect(buttons(root)).toEqual([]);
    expect(root.textContent).toContain('liberado');
  });
});

const baseState = (over: Partial<UiState> = {}): UiState => ({ ...initialState, conn: 'open', ...over });
function island(state: UiState, over: Partial<IslandProps> = {}) {
  const props: IslandProps = {
    state,
    minimized: [],
    onFocusSession: vi.fn(),
    confirm: vi.fn(() => Promise.resolve(true)),
    openDialog: vi.fn(),
    trustedOnly: false,
    resolveProposal: vi.fn(() => Promise.resolve(true)),
    answerPermission: vi.fn(() => Promise.resolve(null)),
    answerSuggestion: vi.fn(() => Promise.resolve(null)),
    ...over,
  };
  const r = render(<Island {...props} />);
  return { ...r, props, el: r.container.querySelector('[data-ui="island"]') as HTMLElement };
}

describe('Island with permission cards', () => {
  const pushCard = (s: UiState, c: PermissionCard) => reduce(s, { type: 'push', msg: { type: 'permission_card', card: c } } as MainToRenderer);
  const withCard = (c = card()) => pushCard(baseState(), c);

  it('opens by itself when a card is pending (no hover needed) and shows it', () => {
    const { el } = island(withCard());
    expect(el.querySelector('.ji-panel')).not.toBeNull();
    expect(el.querySelector('.ji-approval')).not.toBeNull();
    expect(el.querySelector('.ji-attn')).not.toBeNull();
  });

  it('Esc closes it until a new card arrives', () => {
    const { el, props, rerender } = island(withCard());
    act(() => {
      fireEvent.keyDown(el, { key: 'Escape' });
    });
    expect(el.querySelector('.ji-panel')).toBeNull();
    rerender(<Island {...props} state={pushCard(withCard(), card({ id: 'c2', number: 8 }))} />);
    expect(el.querySelector('.ji-panel')).not.toBeNull();
  });

  it('a click calls answerPermission with the card id and the decision only', () => {
    const { el, props } = island(withCard());
    arm();
    pointerClick(btn(el, 'Sempre neste projeto'));
    expect(props.answerPermission).toHaveBeenCalledWith('c1', 'always_exact');
  });

  it('"responda na janela" is not shown for a session that has a card open, only without one', () => {
    const sess = { s1: { id: 's1', nodeId: 'n', role: 'worker' as const, status: 'waiting_user' as const, createdAt: 1, updatedAt: 1, kind: 'pty' as const, preset: 'claude', projectRoot: 'C:\\p', title: 'sessão um', askingUser: true } };
    const ask = { requestId: 'a1', sessionId: 's1', tool: 'Bash', at: 1 };
    const without = island(baseState({ sessions: sess, claudeAsks: [ask] }));
    act(() => {
      fireEvent.mouseEnter(without.el);
    });
    expect(without.el.textContent).toContain('responda na janela');
    cleanup();
    const carded = island({ ...withCard(), sessions: sess, claudeAsks: [ask] });
    expect(carded.el.querySelector('.ji-approval')).not.toBeNull();
    expect(carded.el.textContent).not.toContain('responda na janela');
  });

  it('a rule suggestion shows its text and answers through answerSuggestion (accept needs a real click)', () => {
    const s = reduce(baseState(), {
      type: 'push',
      msg: { type: 'rule_suggestion', id: 'g1', projectRoot: 'C:\\p', count: 3, learn: { kind: 'command_exact', label: 'pnpm test' }, text: 'Você já liberou "pnpm test" 3 vezes. Deixar sempre liberado neste projeto?' },
    } as MainToRenderer);
    const { el, props } = island(s);
    act(() => {
      fireEvent.mouseEnter(el);
    });
    expect(el.textContent).toContain('Você já liberou "pnpm test" 3 vezes');
    arm();
    fireEvent.click(btn(el, 'Sempre neste projeto'), { detail: 0 });
    expect(props.answerSuggestion).not.toHaveBeenCalled();
    pointerClick(btn(el, 'Sempre neste projeto'));
    expect(props.answerSuggestion).toHaveBeenLastCalledWith('g1', true);
  });

  it('"Agora não" answers a suggestion with accept false', () => {
    const s = reduce(baseState(), {
      type: 'push',
      msg: { type: 'rule_suggestion', id: 'g2', projectRoot: 'C:\p', count: 3, learn: { kind: 'command_exact', label: 'pnpm test' }, text: 'Deixar sempre liberado?' },
    } as MainToRenderer);
    const { el, props } = island(s);
    act(() => {
      fireEvent.mouseEnter(el);
    });
    fireEvent.click(btn(el, 'Agora não'));
    expect(props.answerSuggestion).toHaveBeenLastCalledWith('g2', false);
  });
});

describe('permissionActions', () => {
  it('the request carries the card id and the decision, never the command text', () => {
    const sent: RendererToMainInput[] = [];
    const api = { send: (m: RendererToMainInput) => void sent.push(m), on: (_cb: (m: MainToRenderer) => void) => () => {} };
    const dispatched: unknown[] = [];
    const actions = permissionActions(createRpc(api), (a) => dispatched.push(a));
    void actions.answerCard('c1', 'always_exact').catch(() => {});
    void actions.answerSuggestion('g1', true).catch(() => {});
    const reqs = sent.map((m) => (m.type === 'request' ? m.req : m));
    expect(reqs).toEqual([
      { type: 'answer_permission_card', requestId: 'c1', decision: 'always_exact' },
      { type: 'answer_rule_suggestion', suggestionId: 'g1', accept: true },
    ]);
    expect(JSON.stringify(reqs)).not.toContain('pnpm');
  });
});

describe('PermissionCardView: who is asking', () => {
  it('names Codex for a codex session and Claude otherwise', () => {
    const codex = view(card(), { preset: 'codex' }).root;
    expect(codex.getAttribute('aria-label')).toBe('Codex pede permissão');
    expect(codex.textContent).toContain('Codex pede permissão #7');
    cleanup();
    expect(view(card(), { preset: 'claude' }).root.textContent).toContain('Claude pede permissão #7');
  });
});
