// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MemoryProposal } from '@jarbas/protocol';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';
import { createRpc } from '../../src/renderer/rpc';
import { SHOW_PENDING_EVENT } from '../../src/renderer/dialogs/pending-cards';
import { Island, type IslandProps, brainConfirm } from '../../src/renderer/island/Island';
import { initialState } from '../../src/renderer/state/reducers';
import type { SessionView, UiState } from '../../src/renderer/state/types';

// React's act() environment flag for a non-jest runner.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = 1_000_000;

const sv = (id: string, status: SessionView['status'], over: Partial<SessionView> = {}): SessionView => ({
  id,
  nodeId: 'n',
  role: 'worker',
  status,
  createdAt: 1,
  updatedAt: 1,
  kind: 'pty',
  preset: 'shell',
  projectRoot: 'C:\\p',
  title: `sessão ${id}`,
  askingUser: status === 'waiting_user',
  ...over,
});
const req = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  action: 'send_to_session' as const,
  sessionId: 'a',
  summary: `Jarbas quer enviar à sessão "sessão a" (shell): pnpm build`,
  createdAt: T0 - 1000,
  expiresAt: T0 + 30_000,
  ...over,
});

/** A destructive request: only these keep the 400 ms arming, the scroll gate and the click-only rule. */
const rreq = (id: string, over: Record<string, unknown> = {}) =>
  req(id, { risk: { kind: 'destructive' as const, reasons: ['apaga arquivos'], does: 'apaga', may: 'perde dados' }, ...over });

const baseState = (over: Partial<UiState> = {}): UiState => ({
  ...initialState,
  conn: 'open',
  sessions: { a: sv('a', 'running'), b: sv('b', 'waiting_user'), c: sv('c', 'stalled'), d: sv('d', 'running'), e: sv('e', 'done') },
  ...over,
});

function setup(over: Partial<IslandProps> = {}) {
  const props: IslandProps = {
    state: baseState(),
    minimized: [],
    onFocusSession: vi.fn(),
    confirm: vi.fn(() => Promise.resolve(true)),
    openDialog: vi.fn(),
    // jsdom events are never trusted; production keeps the default (true), covered by its own test below
    trustedOnly: false,
    resolveProposal: vi.fn(() => Promise.resolve(true)),
    ...over,
  };
  const r = render(<Island {...props} />);
  const island = r.container.querySelector('[data-ui="island"]') as HTMLElement;
  return { ...r, props, island };
}

const expand = (island: HTMLElement) => {
  act(() => {
    fireEvent.mouseEnter(island);
  });
};
/** A real pointer click: pointerdown then click with detail >= 1 (what a mouse produces). */
const pointerClick = (el: Element) => {
  fireEvent.pointerDown(el, { button: 0, isPrimary: true });
  fireEvent.click(el, { detail: 1 });
};
const arm = () => act(() => vi.advanceTimersByTime(600));

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Island compact', () => {
  it('shows the counters (running · waiting · idle), finished sessions not counted', () => {
    const { island } = setup();
    expect(island.textContent).toContain('2 rodando');
    expect(island.textContent).toContain('1 aguardando');
    expect(island.textContent).toContain('1 ociosa');
    expect(island.querySelector('.ji-panel')).toBeNull();
  });

  it('amber attention dot only when something asks for the user', () => {
    const quiet = setup({ state: baseState({ sessions: { a: sv('a', 'running') } }) });
    expect(quiet.island.querySelector('.ji-attn')).toBeNull();
    cleanup();
    const busy = setup({ state: baseState({ sessions: { a: sv('a', 'running') }, approvals: [req('r1')] }) });
    expect(busy.island.querySelector('.ji-attn')).not.toBeNull();
  });

  it('a pending Jarbas request opens the island by itself; Esc closes it until a new request arrives', () => {
    const { island, props, rerender } = setup({ state: baseState({ approvals: [req('r1')] }) });
    expect(island.querySelector('.ji-panel')).not.toBeNull();
    expect(island.querySelector('.ji-approval')).not.toBeNull();
    act(() => {
      fireEvent.keyDown(island, { key: 'Escape' });
    });
    expect(island.querySelector('.ji-panel')).toBeNull();
    // leaving with the mouse does not bring it back while the same request is pending
    act(() => {
      fireEvent.mouseEnter(island);
      fireEvent.mouseLeave(island);
      vi.advanceTimersByTime(2_000);
    });
    expect(island.querySelector('.ji-panel')).toBeNull();
    rerender(<Island {...props} state={baseState({ approvals: [req('r1'), req('r2')] })} />);
    expect(island.querySelector('.ji-panel')).not.toBeNull();
    // resolved: collapsed again, and hover opens it as before
    rerender(<Island {...props} state={baseState({ approvals: [] })} />);
    expect(island.querySelector('.ji-panel')).toBeNull();
    expand(island);
    expect(island.querySelector('.ji-panel')).not.toBeNull();
  });

  it('minimized windows show their name and restore on click', () => {
    const { island, props } = setup({ minimized: [{ id: 'c', title: 'front shell' }] });
    const icon = island.querySelector('.ji-mini') as HTMLElement;
    expect(icon.getAttribute('aria-label')).toBe('Restaurar front shell');
    expect(icon.textContent).toBe('⤢front shell');
    expect(icon.querySelector('.ji-dot')).not.toBeNull();
    fireEvent.click(icon);
    expect(props.onFocusSession).toHaveBeenCalledWith('c');
  });
});

describe('Island expanded', () => {
  it('expands on hover and collapses shortly after the pointer leaves', () => {
    const { island } = setup();
    expand(island);
    expect(island.querySelector('.ji-panel')).not.toBeNull();
    act(() => {
      fireEvent.mouseLeave(island);
    });
    act(() => vi.advanceTimersByTime(1000));
    expect(island.querySelector('.ji-panel')).toBeNull();
  });

  it('expands on keyboard focus and Escape collapses it', () => {
    const { island } = setup();
    const pill = island.querySelector('.ji-pill') as HTMLElement;
    act(() => pill.focus());
    expect(island.querySelector('.ji-panel')).not.toBeNull();
    act(() => {
      fireEvent.keyDown(pill, { key: 'Escape' });
    });
    expect(island.querySelector('.ji-panel')).toBeNull();
  });

  it('after a click inside, leaving with the mouse still collapses it (focus from a click does not pin it open)', () => {
    const { island } = setup();
    expand(island);
    const action = screen.getByRole('button', { name: 'Nova sessão' });
    act(() => {
      fireEvent.pointerDown(action);
      action.focus();
      fireEvent.click(action, { detail: 1 });
    });
    act(() => {
      fireEvent.mouseLeave(island);
    });
    act(() => vi.advanceTimersByTime(1000));
    expect(island.querySelector('.ji-panel')).toBeNull();
  });

  it('session rows focus/restore their window', () => {
    const { island, props } = setup();
    expand(island);
    fireEvent.click(screen.getByRole('button', { name: /sessão c/ }));
    expect(props.onFocusSession).toHaveBeenCalledWith('c');
  });

  it("Claude's permission notice tells to answer in the window and focuses it on click", () => {
    const { island, props } = setup({ state: baseState({ claudeAsks: [{ requestId: 'p1', sessionId: 'b', tool: 'Bash', at: T0 }] }) });
    expand(island);
    const notice = island.querySelector('.ji-ask') as HTMLElement;
    expect(notice.textContent).toContain('Pediu permissão para Bash');
    expect(notice.textContent).toContain('responda na janela');
    expect(notice.textContent).toContain('sessão b');
    fireEvent.click(notice);
    expect(props.onFocusSession).toHaveBeenCalledWith('b');
  });

  it("Claude's permission notice for a minimized window says so, and one click restores the window", () => {
    const { island, props } = setup({ minimized: [{ id: 'b', title: 'sessão b' }], state: baseState({ claudeAsks: [{ requestId: 'p1', sessionId: 'b', tool: 'Bash', at: T0 }] }) });
    expand(island);
    const notice = island.querySelector('.ji-ask') as HTMLElement;
    expect(notice.textContent).toContain('a janela está minimizada: clique aqui para abrir e responder');
    expect(notice.textContent).not.toContain('responda na janela');
    fireEvent.click(notice);
    expect(props.onFocusSession).toHaveBeenCalledWith('b');
  });

  it('quick actions ask for the dialogs', () => {
    const { island, props } = setup();
    expand(island);
    fireEvent.click(screen.getByRole('button', { name: 'Nova sessão' }));
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Projetos' }));
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Tarefas' }));
    expect(props.openDialog).toHaveBeenNthCalledWith(1, 'new_session');
    expect(props.openDialog).toHaveBeenNthCalledWith(2, 'register_project');
    expect(props.openDialog).toHaveBeenNthCalledWith(3, 'tasks');
  });
});

describe('ApprovalCard', () => {
  const withApproval = (over: Partial<IslandProps> = {}, r = req('r1')) => {
    const s = setup({ state: baseState({ approvals: [r] }), ...over });
    expand(s.island);
    return s;
  };
  const card = (island: HTMLElement) => island.querySelector('.ji-approval') as HTMLElement;
  const btn = (island: HTMLElement, name: string) => {
    const b = [...card(island).querySelectorAll('button')].find((x) => x.textContent === name);
    if (!b) throw new Error(`no ${name}`);
    return b as HTMLButtonElement;
  };

  it('shows action, session, the exact text line by line with a prefix, and the countdown', () => {
    const { island } = withApproval({}, req('r1', { summary: 'linha um\nlinha dois' }));
    const c = card(island);
    expect(c.textContent).toContain('Enviar texto');
    expect(c.textContent).toContain('sessão a');
    const lines = [...c.querySelectorAll('.ji-code-line')].map((l) => l.textContent);
    expect(lines).toEqual(['│ linha um', '│ linha dois']);
    expect(c.textContent).toContain('expira em 0:30');
  });

  it('Confirmar (pointer click) sends brain_confirm with the right id', () => {
    const { island, props } = withApproval({ state: baseState({ approvals: [req('r0'), req('r1')] }) });
    arm();
    const cards = island.querySelectorAll('.ji-approval');
    const second = [...cards[1]!.querySelectorAll('button')].find((b) => b.textContent === 'Confirmar')!;
    pointerClick(second);
    expect(props.confirm).toHaveBeenCalledTimes(1);
    expect(props.confirm).toHaveBeenCalledWith('r1', true);
  });

  it('without risk: a click right after the card appeared confirms (no 400 ms arming); the hint offers “sim”', () => {
    const { island, props } = withApproval({}, req('r1', { number: 4 }));
    pointerClick(btn(island, 'Confirmar'));
    expect(props.confirm).toHaveBeenCalledWith('r1', true);
    expect(card(island).textContent).toContain('diga/digite “sim”');
  });

  it('a careful request (not known to be read-only): arming, no Enter, and the hint asks for the click or the number', () => {
    const { island, props } = withApproval({}, req('r1', { number: 4, careful: true }));
    expect(card(island).textContent).toContain('não é só leitura');
    expect(card(island).textContent).not.toContain('diga/digite');
    // right after it appeared: not armed yet
    pointerClick(btn(island, 'Confirmar'));
    expect(props.confirm).not.toHaveBeenCalled();
    // Enter never confirms
    arm();
    fireEvent.click(btn(island, 'Confirmar'), { detail: 0 });
    expect(props.confirm).not.toHaveBeenCalled();
    pointerClick(btn(island, 'Confirmar'));
    expect(props.confirm).toHaveBeenCalledWith('r1', true);
  });

  it('a risky request: the second click of a double-click (detail 2) never confirms', () => {
    const { island, props } = withApproval({}, rreq('r1'));
    arm();
    fireEvent.pointerDown(btn(island, 'Confirmar'), { button: 0, isPrimary: true });
    fireEvent.click(btn(island, 'Confirmar'), { detail: 2 });
    expect(props.confirm).not.toHaveBeenCalled();
    pointerClick(btn(island, 'Confirmar'));
    expect(props.confirm).toHaveBeenCalledWith('r1', true);
  });

  it('"Ver" lifting the island re-arms a risky card: a click right after it is ignored', () => {
    const { island, props } = withApproval({}, rreq('r1'));
    arm();
    act(() => void window.dispatchEvent(new Event(SHOW_PENDING_EVENT)));
    pointerClick(btn(island, 'Confirmar'));
    expect(props.confirm).not.toHaveBeenCalled();
    arm();
    pointerClick(btn(island, 'Confirmar'));
    expect(props.confirm).toHaveBeenCalledWith('r1', true);
  });

  it('without risk, Enter (a keyboard click) confirms', () => {
    const { island, props } = withApproval();
    fireEvent.click(btn(island, 'Confirmar'), { detail: 0 });
    expect(props.confirm).toHaveBeenCalledWith('r1', true);
  });

  it('with risk: the hint says click only, and neither the voice nor Enter is offered', () => {
    const { island } = withApproval({}, rreq('r1'));
    expect(card(island).textContent).toContain('só o clique do mouse confirma');
    expect(card(island).textContent).not.toContain('diga/digite');
  });

  it('SHOW_PENDING_EVENT (the "Ver" of a dialog banner) brings back a card the island had dismissed', () => {
    const { island } = withApproval();
    expect(card(island)).toBeTruthy();
    fireEvent.keyDown(island, { key: 'Escape' });
    expect(island.querySelector('.ji-approval')).toBeNull();
    act(() => void window.dispatchEvent(new Event(SHOW_PENDING_EVENT)));
    expect(card(island)).toBeTruthy();
  });

  it('Recusar sends approve=false (keyboard allowed: refusing is safe)', () => {
    const { island, props } = withApproval();
    arm();
    fireEvent.click(btn(island, 'Recusar'), { detail: 0 });
    expect(props.confirm).toHaveBeenCalledWith('r1', false);
  });

  it('Enter / Space never confirm (only a pointer click does)', () => {
    const { island, props } = withApproval({}, rreq('r1'));
    arm();
    const yes = btn(island, 'Confirmar');
    act(() => yes.focus());
    expect(document.activeElement).toBe(yes); // still focusable
    for (const key of ['Enter', ' ']) {
      fireEvent.keyDown(yes, { key });
      fireEvent.keyUp(yes, { key });
      fireEvent.keyDown(card(island), { key });
    }
    // what a browser dispatches for a keyboard activation: a click with detail 0 and no pointerdown
    fireEvent.click(yes, { detail: 0 });
    // a synthetic click without a preceding pointerdown
    fireEvent.click(yes, { detail: 1 });
    expect(props.confirm).not.toHaveBeenCalled();
  });

  it('Enter on the focused Confirmar is prevented (no implicit activation)', () => {
    const { island } = withApproval({}, rreq('r1'));
    const yes = btn(island, 'Confirmar');
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    yes.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });

  it('a click right after the card appeared is ignored (no accidental confirm while the island opens)', () => {
    const { island, props } = withApproval({}, rreq('r1'));
    pointerClick(btn(island, 'Confirmar'));
    expect(props.confirm).not.toHaveBeenCalled();
    arm();
    pointerClick(btn(island, 'Confirmar'));
    expect(props.confirm).toHaveBeenCalledTimes(1);
  });

  it('buttons are disabled while the request is in flight; a failure is shown and re-enables them', async () => {
    let fail!: (e: Error) => void;
    const confirm = vi.fn(() => new Promise((_, rej) => (fail = rej)));
    const { island } = withApproval({ confirm });
    arm();
    pointerClick(btn(island, 'Confirmar'));
    expect(btn(island, 'Confirmar').disabled).toBe(true);
    expect(btn(island, 'Recusar').disabled).toBe(true);
    pointerClick(btn(island, 'Confirmar'));
    expect(confirm).toHaveBeenCalledTimes(1);
    await act(async () => {
      fail(new Error('pedido não encontrado'));
    });
    expect(card(island).textContent).toContain('pedido não encontrado');
    expect(btn(island, 'Confirmar').disabled).toBe(false);
  });

  it('shows the resolution briefly (aprovado / recusado / expirou) and then removes it', () => {
    const r = req('r1');
    const state = baseState({
      resolutions: [
        { requestId: 'r1', request: r, outcome: 'approved', at: T0 },
        { requestId: 'r2', request: req('r2'), outcome: 'rejected', at: T0 },
        { requestId: 'r3', request: req('r3'), outcome: 'expired', at: T0 },
      ],
    });
    const { island } = setup({ state });
    expand(island);
    const text = island.querySelector('.ji-approvals')!.textContent!;
    expect(text).toContain('aprovado');
    expect(text).toContain('recusado');
    expect(text).toContain('expirou');
    expect(island.querySelectorAll('.ji-approval button').length).toBe(0);
    act(() => vi.advanceTimersByTime(4000));
    expect(island.querySelectorAll('.ji-approval').length).toBe(0);
  });

  it('a request past its expiry shows "expirou" without buttons', () => {
    const { island } = withApproval({}, req('r1', { expiresAt: T0 + 2000 }));
    expect(btn(island, 'Confirmar')).toBeTruthy();
    act(() => vi.advanceTimersByTime(2100));
    expect(card(island).textContent).toContain('expirou');
    expect(card(island).querySelectorAll('button').length).toBe(0);
  });

  it('malicious text is shown escaped: no element is created and no button is forged', () => {
    const evil = '<script>window.__pwned=1</script>\n<img src=x onerror="window.__pwned=2">\n[Confirmar] <button>Confirmar</button>';
    const { island } = withApproval({}, req('r1', { summary: evil, sessionId: 'x' }));
    const c = card(island);
    expect(c.querySelector('script, img')).toBeNull();
    expect(c.querySelectorAll('button').length).toBe(2);
    expect([...c.querySelectorAll('.ji-code-line')].map((l) => l.textContent)).toEqual([
      '│ <script>window.__pwned=1</script>',
      '│ <img src=x onerror="window.__pwned=2">',
      '│ [Confirmar] <button>Confirmar</button>',
    ]);
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
  });
});

describe('brainConfirm', () => {
  it('sends a brain_confirm request with the request id over the IPC channel', () => {
    const sent: RendererToMainInput[] = [];
    const api = { send: (m: RendererToMainInput) => void sent.push(m), on: (_cb: (m: MainToRenderer) => void) => () => {} };
    const confirm = brainConfirm(createRpc(api));
    void confirm('req-42', true).catch(() => {});
    void confirm('req-43', false).catch(() => {});
    expect(sent.map((m) => (m.type === 'request' ? m.req : m))).toEqual([
      { type: 'brain_confirm', requestId: 'req-42', approve: true },
      { type: 'brain_confirm', requestId: 'req-43', approve: false },
    ]);
  });
});

describe('ApprovalCard fix round', () => {
  const yesOf = (el: Element) => [...el.querySelectorAll('button')].find((b) => b.textContent === 'Confirmar') as HTMLButtonElement;
  const props = (state: UiState): IslandProps => ({
    state,
    minimized: [],
    onFocusSession: vi.fn(),
    confirm: vi.fn(() => Promise.resolve(true)),
    openDialog: vi.fn(),
    trustedOnly: false,
    resolveProposal: vi.fn(() => Promise.resolve(true)),
  });
  const mount = (p: IslandProps) => {
    const r = render(<Island {...p} />);
    const island = r.container.querySelector('[data-ui="island"]') as HTMLElement;
    expand(island);
    return { ...r, island };
  };

  it('re-arms the remaining cards when the list changes (a card moving under the cursor cannot be confirmed at once)', () => {
    const p = props(baseState({ approvals: [rreq('r0'), rreq('r1')] }));
    const { island, rerender } = mount(p);
    arm();
    rerender(<Island {...p} state={baseState({ approvals: [rreq('r1')] })} />);
    act(() => vi.advanceTimersByTime(200));
    pointerClick(yesOf(island.querySelector('.ji-approval')!));
    expect(p.confirm).not.toHaveBeenCalled();
    arm();
    pointerClick(yesOf(island.querySelector('.ji-approval')!));
    expect(p.confirm).toHaveBeenCalledWith('r1', true);
  });

  it('a pointerdown before the re-arm does not count even if the click comes later', () => {
    const p = props(baseState({ approvals: [rreq('r0'), rreq('r1')] }));
    const { island, rerender } = mount(p);
    arm();
    fireEvent.pointerDown(yesOf(island.querySelectorAll('.ji-approval')[1]!), { button: 0, isPrimary: true });
    rerender(<Island {...p} state={baseState({ approvals: [rreq('r1')] })} />);
    arm();
    fireEvent.click(yesOf(island.querySelector('.ji-approval')!), { detail: 1 });
    expect(p.confirm).not.toHaveBeenCalled();
  });

  it('a button that moved since it was armed (panel scrolled, hint removed: no re-render) re-arms on press', () => {
    let top = 100;
    const original = HTMLButtonElement.prototype.getBoundingClientRect;
    HTMLButtonElement.prototype.getBoundingClientRect = function () {
      return { top, left: 0, right: 80, bottom: top + 20, width: 80, height: 20, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
    onTestFinished(() => {
      HTMLButtonElement.prototype.getBoundingClientRect = original;
    });
    const p = props(baseState({ approvals: [rreq('r1')] }));
    const { island } = mount(p); // armed with the button at top 100
    const yes = yesOf(island);
    arm();
    top = 160; // the panel scrolled (no re-render): the button is now somewhere else under the pointer
    pointerClick(yes);
    expect(p.confirm).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(200));
    pointerClick(yes); // still within ARM_MS of the re-arm
    expect(p.confirm).not.toHaveBeenCalled();
    arm();
    pointerClick(yes); // stable for ARM_MS at the new place
    expect(p.confirm).toHaveBeenCalledWith('r1', true);
  });

  it('pointer leaving the button disarms the press', () => {
    const p = props(baseState({ approvals: [rreq('r1')] }));
    const { island } = mount(p);
    arm();
    const yes = yesOf(island);
    fireEvent.pointerDown(yes, { button: 0, isPrimary: true });
    fireEvent.pointerLeave(yes);
    fireEvent.click(yes, { detail: 1 });
    expect(p.confirm).not.toHaveBeenCalled();
  });

  it('untrusted (script-dispatched) clicks never confirm by default', () => {
    const p = { ...props(baseState({ approvals: [req('r1')] })), trustedOnly: undefined };
    const { island } = mount(p);
    arm();
    pointerClick(yesOf(island));
    expect(p.confirm).not.toHaveBeenCalled();
  });

  describe('long text', () => {
    let restore: (() => void) | undefined;
    beforeEach(() => {
      const sh = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
      const ch = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get() {
          return (this as HTMLElement).classList.contains('ji-code') ? 600 : 0;
        },
      });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get() {
          return (this as HTMLElement).classList.contains('ji-code') ? 220 : 0;
        },
      });
      restore = () => {
        // the real getters live on Element.prototype: drop the overrides (or put back an own one, if there was one)
        if (sh) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', sh);
        else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
        if (ch) Object.defineProperty(HTMLElement.prototype, 'clientHeight', ch);
        else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
      };
    });
    afterEach(() => restore?.());

    it('without risk, long text does not gate Confirmar (no forced scroll)', () => {
      const long = Array.from({ length: 30 }, (_, i) => `linha ${i + 1}`).join('\n');
      const p = props(baseState({ approvals: [req('r1', { summary: long })] }));
      const { island } = mount(p);
      const c = island.querySelector('.ji-approval')!;
      expect(yesOf(c).disabled).toBe(false);
      expect(c.textContent).not.toContain('role para ver tudo');
      pointerClick(yesOf(c));
      expect(p.confirm).toHaveBeenCalledWith('r1', true);
    });

    it('Confirmar stays disabled until the whole text was scrolled into view', () => {
      const long = Array.from({ length: 30 }, (_, i) => `linha ${i + 1}`).join('\n');
      const p = props(baseState({ approvals: [rreq('r1', { summary: long })] }));
      const { island } = mount(p);
      arm();
      const c = island.querySelector('.ji-approval')!;
      expect(yesOf(c).disabled).toBe(true);
      expect(c.textContent).toContain('role para ver tudo · 30 linhas');
      pointerClick(yesOf(c));
      expect(p.confirm).not.toHaveBeenCalled();
      const code = c.querySelector('.ji-code') as HTMLElement;
      code.scrollTop = 100;
      fireEvent.scroll(code);
      expect(yesOf(c).disabled).toBe(true);
      code.scrollTop = 380;
      fireEvent.scroll(code);
      expect(yesOf(c).disabled).toBe(false);
      expect(c.textContent).not.toContain('role para ver tudo');
      arm();
      pointerClick(yesOf(c));
      expect(p.confirm).toHaveBeenCalledWith('r1', true);
    });
  });

  it('known daemon errors are shown in PT-BR', async () => {
    const p = { ...props(baseState({ approvals: [req('r1')] })), confirm: vi.fn(() => Promise.reject(new Error('unknown or expired brain request'))) };
    const { island } = mount(p);
    arm();
    await act(async () => {
      pointerClick(yesOf(island));
    });
    expect(island.querySelector('.ji-approval')!.textContent).toContain('pedido expirou ou já foi respondido');
  });

  it('announces resolutions and expiry in a polite live region (also while collapsed)', () => {
    const p = props(baseState({ approvals: [req('r1'), req('r2', { expiresAt: T0 + 1500 })] }));
    const r = render(<Island {...p} />);
    const live = r.container.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(live).not.toBeNull();
    act(() => vi.advanceTimersByTime(2000));
    expect(live.textContent).toContain('expirou');
    r.rerender(<Island {...p} state={baseState({ approvals: [], resolutions: [{ requestId: 'r1', request: req('r1'), outcome: 'approved', at: T0 + 2000 }] })} />);
    expect(live.textContent).toContain('aprovado');
  });

  it('forgets in-flight state of requests that left the list', async () => {
    let resolve!: (v: unknown) => void;
    const p = { ...props(baseState({ approvals: [req('r1')] })), confirm: vi.fn(() => new Promise((r) => (resolve = r))) };
    const { island, rerender } = mount(p);
    arm();
    pointerClick(yesOf(island));
    expect(yesOf(island).disabled).toBe(true);
    // gone (e.g. re-list after a reconnect) and back again: not stuck disabled
    rerender(<Island {...p} state={baseState({ approvals: [] })} />);
    rerender(<Island {...p} state={baseState({ approvals: [req('r1')] })} />);
    arm();
    expect(yesOf(island).disabled).toBe(false);
    await act(async () => resolve(true));
  });
});

describe('Island — paired client alert', () => {
  afterEach(cleanup);
  it('shows the alert (attention + panel text) until dismissed', () => {
    const dismiss = vi.fn();
    const { island } = setup({ state: baseState({ pairedAlert: T0 }), dismissPairedAlert: dismiss });
    expect(island.className).toContain('has-attention');
    fireEvent.mouseEnter(island);
    const alert = island.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.textContent).toContain('Um cliente foi pareado com o Jarbas');
    expect(alert.textContent).toContain('Se não foi você, feche o Jarbas e reinicie.');
    fireEvent.click([...alert.querySelectorAll('button')].find((b) => b.textContent === 'Entendi')!);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('no alert without a paired_client', () => {
    const { island } = setup();
    fireEvent.mouseEnter(island);
    expect(island.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('Island — memory proposals (Plan 3M-1)', () => {
  const proposal = (id: number, over: Partial<MemoryProposal> = {}): MemoryProposal => ({
    id,
    status: 'pendente' as const,
    reason: 'o usuário pediu',
    createdAt: T0 - 1000,
    expiresAt: T0 + 7 * 86_400_000,
    resolvedAt: null,
    sourceConversationId: 'c1',
    untrustedContext: false,
    operations: [
      {
        tipo: 'substituir' as const,
        id: 3,
        categoria: 'preferencia' as const,
        texto: 'Prefere respostas bem curtas.',
        anterior: { categoria: 'preferencia' as const, texto: 'Prefere respostas curtas.' },
      },
    ],
    ...over,
  });
  const withProposal = (p = proposal(7)) => {
    const t = setup({ state: baseState({ proposals: [p] }) });
    expand(t.island);
    return t;
  };
  const pcard = (island: HTMLElement) => island.querySelector('.jm-proposal') as HTMLElement;
  const pbutton = (island: HTMLElement, name: string) => [...pcard(island).querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;

  it('shows the old text struck through and the new one, the category, the reason and the date; the amber dot is on', () => {
    const { island } = withProposal();
    expect(island.classList.contains('has-attention')).toBe(true);
    const c = pcard(island);
    expect(c.querySelector('del.jm-old')!.textContent).toBe('Prefere respostas curtas.');
    expect(c.querySelector('.jm-new')!.textContent).toBe('Prefere respostas bem curtas.');
    expect(c.querySelector('.jm-op-kind')!.textContent).toContain('preferência');
    expect(c.textContent).toContain('Motivo: o usuário pediu');
    expect(c.textContent).toContain('proposta em ');
    expect(c.textContent).toContain('confirmo 7');
  });

  it('Aprovar only with an armed pointer click; Enter never approves', () => {
    const { island, props } = withProposal(proposal(7, { untrustedContext: true }));
    fireEvent.keyDown(pbutton(island, 'Aprovar'), { key: 'Enter' });
    pointerClick(pbutton(island, 'Aprovar')); // not armed yet
    expect(props.resolveProposal).not.toHaveBeenCalled();
    arm();
    fireEvent.keyDown(pbutton(island, 'Aprovar'), { key: 'Enter' });
    fireEvent.click(pbutton(island, 'Aprovar'), { detail: 0 }); // keyboard activation, even when armed
    expect(props.resolveProposal).not.toHaveBeenCalled();
    pointerClick(pbutton(island, 'Aprovar'));
    expect(props.resolveProposal).toHaveBeenCalledWith(7, true);
  });

  it('a proposal both pending (stale re-list) and recently resolved shows exactly one card, with its outcome', () => {
    const p = proposal(7);
    const t = setup({ state: baseState({ proposals: [p], proposalResolutions: [{ proposal: p, outcome: 'aprovada', at: T0 }] }) });
    expand(t.island);
    const cards = t.island.querySelectorAll('.jm-proposal');
    expect(cards.length).toBe(1);
    expect(cards[0]!.classList.contains('is-aprovada')).toBe(true);
    expect(cards[0]!.querySelector('button')).toBeNull();
  });

  it('a pending proposal past its expiry is not actionable: no Aprovar, no amber dot', () => {
    const t = setup({ state: baseState({ sessions: {}, proposals: [proposal(7, { expiresAt: T0 - 1 })] }) });
    expand(t.island);
    expect(t.island.classList.contains('has-attention')).toBe(false);
    const c = t.island.querySelector('.jm-proposal');
    expect(c?.querySelector('button') ?? null).toBeNull();
  });

  it('a mounted pending proposal stops being actionable when it expires, then goes away (the clock ticks for it)', () => {
    const t = setup({ state: baseState({ sessions: {}, proposals: [proposal(7, { expiresAt: T0 + 1500 })] }) });
    expand(t.island);
    expect(pbutton(t.island, 'Aprovar')).toBeDefined();
    expect(t.island.classList.contains('has-attention')).toBe(true);
    act(() => vi.advanceTimersByTime(2000));
    const c = pcard(t.island);
    expect(c.querySelectorAll('button').length).toBe(0);
    expect(c.querySelector('.jm-outcome')!.textContent).toBe('expirou');
    expect(t.island.classList.contains('has-attention')).toBe(false);
    act(() => vi.advanceTimersByTime(3000));
    expect(t.island.querySelector('.jm-proposal')).toBeNull();
  });

  it('a resolved proposal shows its outcome text and no buttons', () => {
    const p = proposal(9);
    const t = setup({ state: baseState({ proposalResolutions: [{ proposal: p, outcome: 'expirada', at: T0 }] }) });
    expand(t.island);
    const c = pcard(t.island);
    expect(c.querySelector('.jm-outcome')!.textContent).toBe('expirou');
    expect(c.querySelectorAll('button').length).toBe(0);
    expect(t.island.querySelector('[role="status"]')!.textContent).toContain('Proposta de memória #9: expirou');
  });

  it('Recusar sends approve=false (keyboard allowed: refusing is safe)', () => {
    const { island, props } = withProposal();
    arm();
    fireEvent.click(pbutton(island, 'Recusar'), { detail: 0 });
    expect(props.resolveProposal).toHaveBeenCalledWith(7, false);
  });

  it('a malicious proposal text is shown as text', () => {
    const { island } = withProposal(
      proposal(8, { reason: '<img src=x onerror="window.__p=1">', operations: [{ tipo: 'adicionar', categoria: 'fato', texto: '<script>window.__p=1</script>' }] }),
    );
    expect(pcard(island).querySelector('img, script')).toBeNull();
    expect(pcard(island).textContent).toContain('<script>window.__p=1</script>');
  });

  it('the Menu → Memória item opens the memories dialog (Alma, Vault and Reflexões are its tabs)', () => {
    const { island, props } = setup();
    expand(island);
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Memória' }));
    expect(props.openDialog).toHaveBeenCalledWith('memories');
    expect(props.openDialog).toHaveBeenCalledTimes(1);
  });
});

describe('Island — a long message on the card', () => {
  beforeEach(() => vi.useFakeTimers({ now: T0 }));
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('shows the body as literal text with line breaks and a count, and the confirm button below it', () => {
    const body = 'primeira **linha**\n<script>alert(1)</script>';
    const { island, container, props } = setup({ state: baseState({ approvals: [req('r1', { summary: 'Mandar para o Hermes, perfil trabalho, nova sessão', body, reviewOnly: true })] }) });
    expand(island);
    const block = container.querySelector('.ji-body') as HTMLElement;
    expect(block.textContent).toBe(body);
    expect(block.children).toHaveLength(0);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('.ji-body-count')!.textContent).toBe(`2 linhas · ${body.length} caracteres`);
    expect(screen.queryByText(/destrutivo/i)).toBeNull();
    const confirm = screen.getByRole('button', { name: /^confirmar/i });
    expect(block.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    arm();
    pointerClick(confirm);
    expect(props.confirm).toHaveBeenCalledWith('r1', true);
  });
});
