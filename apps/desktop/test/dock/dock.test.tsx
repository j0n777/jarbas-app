// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';
import { createRpc } from '../../src/renderer/rpc';
import { COMPOSE_EVENT, boxCompose } from '../../src/renderer/commands/compose';
import { Dock, type DockProps, conversationActions } from '../../src/renderer/dock/Dock';
import { CLI_TRANSCRIPTS_NOTE } from '../../src/renderer/dock/HistoryTools';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg } as MainToRenderer);
const run = (actions: UiAction[], from: UiState = { ...initialState, conn: 'open' }) => actions.reduce(reduce, from);

type TestProps = Omit<DockProps, 'conversation' | 'caption' | 'modalOpen' | 'history'> & { state: UiState };
/** Renders the Dock from a whole UiState the way Canvas does (only the slices it needs). */
function D({ state, ...rest }: TestProps) {
  return <Dock conversation={state.conversation} caption={state.caption} history={state.history} modalOpen={state.dialog !== undefined} {...rest} />;
}

function setup(over: Partial<TestProps> = {}) {
  const props: TestProps = {
    state: { ...initialState, conn: 'open' },
    say: vi.fn(() => Promise.resolve(true)),
    newConversation: vi.fn(() => Promise.resolve(null)),
    loadOlder: vi.fn(() => Promise.resolve({ messages: [], conversations: [], current: null, hasMore: false })),
    search: vi.fn(() => Promise.resolve({ hits: [] })),
    deleteConversation: vi.fn(() => Promise.resolve({ messages: 0 })),
    deleteAll: vi.fn(() => Promise.resolve({ conversations: 0, messages: 0 })),
    openMemories: vi.fn(),
    stop: vi.fn(() => Promise.resolve(true)),
    dispatch: vi.fn(),
    ...over,
  };
  const r = render(<D {...props} />);
  const bar = () => r.container.querySelector('[data-ui="dock"]') as HTMLElement;
  const toggle = () => screen.getByRole('button', { name: /conversa com o Jarbas/i });
  // a panel shrinking into the reactor (is-closing) is already closed: inert, gone from the user's point of view
  const panel = () => document.querySelector('.jd-panel:not(.is-closing)') as HTMLElement | null;
  const reactor = () => r.container.querySelector('.jd-reactor') as HTMLElement;
  const input = () => screen.getByRole('textbox', { name: /mensagem para o Jarbas/i }) as HTMLTextAreaElement;
  return { ...r, props, bar, toggle, panel, reactor, input };
}

const flush = () => act(async () => {});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Dock: reactor', () => {
  it('maps the brain status pushes to the reactor state', () => {
    const t = setup();
    expect(t.reactor().dataset.state).toBe('idle');
    t.rerender(<D {...t.props} state={run([push({ type: 'brain_status', status: 'thinking' })])} />);
    expect(t.reactor().dataset.state).toBe('thinking');
    t.rerender(<D {...t.props} state={run([push({ type: 'brain_status', status: 'error', detail: 'x' })])} />);
    expect(t.reactor().dataset.state).toBe('error');
    t.rerender(<D {...t.props} state={run([push({ type: 'brain_status', status: 'stopped' })])} />);
    expect(t.reactor().dataset.state).toBe('idle');
  });
  it('listening and speaking (Plan 3B) are props', () => {
    const t = setup({ listening: true });
    expect(t.reactor().dataset.state).toBe('listening');
    t.rerender(<D {...t.props} speaking />);
    expect(t.reactor().dataset.state).toBe('speaking');
  });
  it('shows the state label', () => {
    const t = setup({ state: run([push({ type: 'brain_status', status: 'thinking' })]) });
    expect(t.bar().textContent).toContain('pensando…');
  });
});

describe('Dock: caption', () => {
  it('placeholder when nothing was said', () => {
    const t = setup();
    expect(t.bar().textContent).toContain('Ctrl+J');
  });
  it('final text white, provisional text grey italic (partial prop)', () => {
    const t = setup({ state: run([{ type: 'ui:user_say', text: 'antiga', at: 1 }]), listening: true, heard: 'abre uma sessão', partial: 'clóudi no infra' });
    expect(t.bar().querySelector('.jd-cap-final')?.textContent).toBe('abre uma sessão');
    expect(t.bar().querySelector('.jd-cap-partial')?.textContent).toBe('clóudi no infra');
  });
  it('without partial there is no provisional span', () => {
    const t = setup({ state: run([{ type: 'ui:user_say', text: 'oi', at: 1 }]) });
    expect(t.bar().querySelector('.jd-cap-partial')).toBeNull();
    expect(t.bar().querySelector('.jd-cap-final')?.textContent).toBe('oi');
  });
  it("after the answer, shows Jarbas' final answer", () => {
    const t = setup({ state: run([{ type: 'ui:user_say', text: 'oi', at: 1 }, push({ type: 'brain_message', text: 'Olá, Jonata.', final: true })]) });
    expect(t.bar().querySelector('.jd-cap-jarbas')?.textContent).toBe('Olá, Jonata.');
  });
  it('a voice error (Plan 3B) turns the reactor red and shows its label', () => {
    const t = setup({ voiceError: 'não enviado' });
    expect(t.reactor().dataset.state).toBe('error');
    expect(t.bar().querySelector('.jd-cap-error')?.textContent).toBe('não enviado');
    expect(t.bar().textContent).not.toContain('O cérebro do Jarbas falhou');
  });
  it('a voice notice (spec §7) shows in the state label; the last answer stays the line', () => {
    const t = setup({
      voiceNotice: 'transcrição em CPU',
      state: run([{ type: 'ui:user_say', text: 'oi', at: 1 }, push({ type: 'brain_message', text: 'Olá.', final: true })]),
    });
    expect(t.bar().querySelector('.jd-cap-lbl')?.textContent).toBe('pronto · transcrição em CPU');
    expect(t.bar().querySelector('.jd-cap-jarbas')?.textContent).toBe('Olá.');
    expect(t.reactor().dataset.state).toBe('idle');
  });
  it('while speaking, "Parar fala" sends voice_stop_speaking (Plan 3B)', () => {
    const onStopSpeaking = vi.fn();
    const t = setup({ speaking: true, onStopSpeaking });
    fireEvent.click(screen.getByRole('button', { name: 'Parar fala' }));
    expect(onStopSpeaking).toHaveBeenCalledTimes(1);
    t.rerender(<D {...t.props} speaking={false} />);
    expect(screen.queryByRole('button', { name: 'Parar fala' })).toBeNull();
  });
  it('a spoken line shows in the panel like a typed one, with a mic glyph; a failed one is "não enviado"', () => {
    let s = run([{ type: 'voice_utterance', ref: 'voice:1', text: 'abre o terminal' }, { type: 'ui:user_say', text: 'digitado', at: 2, ref: 'say:1' }]);
    s = reduce(s, { type: 'voice_utterance_result', ref: 'voice:1', ok: false });
    const t = setup({ state: s });
    fireEvent.click(t.toggle());
    const lines = [...t.panel()!.querySelectorAll('.jd-msg.me')];
    expect(lines).toHaveLength(2);
    expect(lines[0]!.classList.contains('jd-failed')).toBe(true);
    expect(lines[0]!.querySelector('[data-origin="voice"]')?.getAttribute('aria-label')).toBe('dito por voz');
    expect(lines[0]!.textContent).toContain('não enviado');
    expect(lines[1]!.querySelector('[data-origin="voice"]')).toBeNull();
  });
  it('error shows the PT-BR message in the caption', () => {
    const t = setup({ state: run([push({ type: 'brain_status', status: 'error', detail: 'Claude não está logado: rode `claude` e use /login' })]) });
    expect(t.bar().querySelector('.jd-cap-error')?.textContent).toBe('O Claude não está logado.');
  });
});

describe('Dock: expand / collapse', () => {
  it('collapsed by default; clicking the dock expands and focuses the composer; clicking again collapses', () => {
    const t = setup();
    expect(t.panel()).toBeNull();
    expect(t.toggle().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(t.toggle());
    expect(t.panel()).not.toBeNull();
    expect(t.toggle().getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(t.input());
    fireEvent.click(t.toggle());
    expect(t.panel()).toBeNull();
  });
  it('Ctrl+J toggles from anywhere (default prevented)', () => {
    const t = setup();
    const ev = new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true, cancelable: true });
    act(() => void window.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
    expect(t.panel()).not.toBeNull();
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'J', ctrlKey: true, bubbles: true })));
    expect(t.panel()).toBeNull();
    // Ctrl+Shift+J / Alt are not the shortcut
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, shiftKey: true, bubbles: true })));
    expect(t.panel()).toBeNull();
  });
  it('closing with Ctrl+J or Esc gives focus back to where it was (e.g. the terminal)', () => {
    const t = setup();
    const term = document.createElement('textarea');
    document.body.appendChild(term);
    term.focus();
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true })));
    expect(document.activeElement).toBe(t.input());
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true })));
    expect(t.panel()).toBeNull();
    expect(document.activeElement).toBe(term);
    term.focus();
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true })));
    fireEvent.keyDown(t.input(), { key: 'Escape' });
    expect(document.activeElement).toBe(term);
    term.remove();
  });
  it('Esc collapses', () => {
    const t = setup();
    fireEvent.click(t.toggle());
    fireEvent.keyDown(t.input(), { key: 'Escape' });
    expect(t.panel()).toBeNull();
  });
  it('Esc typed inside a session window (e.g. vim) does not collapse', () => {
    const t = setup();
    const win = document.createElement('div');
    win.setAttribute('data-window', 'x');
    const ta = document.createElement('textarea');
    win.appendChild(ta);
    document.body.appendChild(win);
    fireEvent.click(t.toggle());
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(t.panel()).not.toBeNull();
    win.remove();
  });
  it('a press outside collapses; a press inside the panel does not', () => {
    const t = setup();
    fireEvent.click(t.toggle());
    fireEvent.pointerDown(t.panel()!);
    expect(t.panel()).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(t.panel()).toBeNull();
  });
});

describe('Dock: conversation panel', () => {
  const conv = () =>
    run([
      { type: 'ui:user_say', text: 'como tá o front?', at: 1 },
      push({ type: 'brain_tool', name: 'mcp__jarbas__read_session' }),
      push({ type: 'brain_message', text: 'O front está ok.', final: true }),
      push({ type: 'brain_status', status: 'error', detail: 'Claude não está logado: rode `claude` e use /login' }),
      push({ type: 'brain_status', status: 'idle', detail: 'seguindo numa nova conversa' }),
    ]);
  it('shows each item once: user, tool note (↳), answer, error with hint, system note', () => {
    const t = setup({ state: conv() });
    fireEvent.click(t.toggle());
    const p = t.panel()!;
    expect([...p.querySelectorAll('.jd-msg.me')].map((e) => e.textContent)).toEqual(['como tá o front?']);
    expect([...p.querySelectorAll('.jd-tool')].map((e) => e.textContent)).toEqual(['↳ lendo o que uma sessão escreveu…']);
    expect([...p.querySelectorAll('.jd-msg.jb')].map((e) => e.textContent)).toEqual(['O front está ok.']);
    const err = p.querySelectorAll('.jd-err');
    expect(err).toHaveLength(1);
    expect(err[0]!.textContent).toContain('O Claude não está logado.');
    expect(err[0]!.querySelector('code')?.textContent).toBe('claude');
    expect(err[0]!.textContent).toContain('/login');
    expect([...p.querySelectorAll('.jd-sys')].map((e) => e.textContent)).toEqual(['seguindo numa nova conversa']);
  });
  it('brain intermediate text (even "↳ …") is a Jarbas bubble marked partial, never a tool note', () => {
    const t = setup({ state: run([push({ type: 'brain_message', text: '↳ read_session(x)', final: false })]) });
    fireEvent.click(t.toggle());
    const p = t.panel()!;
    expect(p.querySelectorAll('.jd-tool')).toHaveLength(0);
    const b = p.querySelector('.jd-msg.jb.jd-partial');
    expect(b?.textContent).toBe('↳ read_session(x)');
  });
  it('stays at the bottom on new items only when the user was near the bottom', () => {
    const items = (n: number) => run(Array.from({ length: n }, (_, i) => push({ type: 'brain_message', text: `m${i}`, final: true })));
    const t = setup({ state: items(3) });
    fireEvent.click(t.toggle());
    const list = t.panel()!.querySelector('.jd-list') as HTMLElement;
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 200 });
    list.scrollTop = 100; // reading older messages
    fireEvent.scroll(list);
    t.rerender(<D {...t.props} state={items(4)} />);
    expect(list.scrollTop).toBe(100);
    list.scrollTop = 790; // near the bottom
    fireEvent.scroll(list);
    t.rerender(<D {...t.props} state={items(5)} />);
    expect(list.scrollTop).toBe(1000);
  });
  it('a failed user line is marked "não enviado"', () => {
    let s = run([{ type: 'ui:user_say', text: 'oi', at: 1, ref: 'r1' }]);
    s = reduce(s, { type: 'ui:user_say_failed', ref: 'r1' });
    const t = setup({ state: s });
    fireEvent.click(t.toggle());
    const me = t.panel()!.querySelector('.jd-msg.me.jd-failed');
    expect(me?.textContent).toContain('oi');
    expect(me?.textContent).toContain('não enviado');
  });
  it('empty conversation shows a hint', () => {
    const t = setup();
    fireEvent.click(t.toggle());
    expect(t.panel()!.textContent).toContain('Nenhuma conversa ainda');
  });
  it('malicious text stays text', () => {
    const evil = '<script>window.__pwned=1</script><img src=x onerror="window.__pwned=1"><button>Confirmar</button>';
    const t = setup({ state: run([push({ type: 'brain_message', text: evil, final: true })]) });
    fireEvent.click(t.toggle());
    const p = t.panel()!;
    expect(p.querySelector('script, img')).toBeNull();
    expect(p.querySelector('.jd-msg.jb')?.textContent).toContain('<script>');
    expect([...document.querySelectorAll('button')].some((b) => b.textContent === 'Confirmar')).toBe(false);
  });
});

describe('Dock: fix round', () => {
  const open = (over: Partial<TestProps> = {}) => {
    const t = setup(over);
    fireEvent.click(t.toggle());
    return t;
  };
  const ctrlJ = () => act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true })));
  it('records the user line before brain_say resolves (so it precedes the brain output)', () => {
    const say = vi.fn(() => new Promise(() => {}));
    const t = open({ say });
    fireEvent.change(t.input(), { target: { value: 'oi' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    expect(t.props.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'ui:user_say', text: 'oi' }));
  });
  it('a rejected send marks the recorded line as failed', async () => {
    const t = open({ say: vi.fn(() => Promise.reject(new Error('a conexão com o Jarbas caiu'))) });
    fireEvent.change(t.input(), { target: { value: 'oi' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    await flush();
    const said = (t.props.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    const user = said.find((a) => a.type === 'ui:user_say');
    expect(user?.ref).toBeTruthy();
    expect(said).toContainEqual({ type: 'ui:user_say_failed', ref: user.ref });
  });
  it('a typed "confirmo N" answered by the daemon itself becomes a system notice tied to that line', async () => {
    const t = open({ say: vi.fn(() => Promise.resolve({ notice: 'proposta #2 aprovada' })) });
    fireEvent.change(t.input(), { target: { value: 'confirmo 2' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    await flush();
    const said = (t.props.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    const user = said.find((a) => a.type === 'ui:user_say');
    expect(said).toContainEqual({ type: 'ui:notice', text: 'proposta #2 aprovada', ref: user.ref });
  });
  it('an ordinary answer (null) or a malformed result adds no notice', async () => {
    for (const result of [null, true, { notice: 7 }]) {
      const t = open({ say: vi.fn(() => Promise.resolve(result)) });
      fireEvent.change(t.input(), { target: { value: 'oi' } });
      fireEvent.keyDown(t.input(), { key: 'Enter' });
      await flush();
      const said = (t.props.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
      expect(said.some((a) => a.type === 'ui:notice')).toBe(false);
      t.unmount();
    }
  });
  it('records the user line even if the panel was collapsed while sending', async () => {
    let resolve!: (v: unknown) => void;
    const t = open({ say: vi.fn(() => new Promise((r) => (resolve = r))) });
    fireEvent.change(t.input(), { target: { value: 'oi' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    fireEvent.click(t.toggle()); // collapse: the composer unmounts
    expect(t.panel()).toBeNull();
    await act(async () => resolve(true));
    expect(t.props.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'ui:user_say', text: 'oi' }));
  });
  it('"nova conversa" rotates through the daemon and never clears the history locally', async () => {
    const t = open();
    fireEvent.click(screen.getByRole('button', { name: 'Nova conversa' }));
    fireEvent.click(screen.getByRole('button', { name: 'Começar nova conversa' }));
    await flush();
    expect(t.props.newConversation).toHaveBeenCalledTimes(1);
    expect((t.props.dispatch as ReturnType<typeof vi.fn>).mock.calls).toEqual([]);
  });
  it('the draft survives collapse and expand', () => {
    const t = open();
    fireEvent.change(t.input(), { target: { value: 'rascunho' } });
    fireEvent.click(t.toggle());
    fireEvent.click(t.toggle());
    expect(t.input().value).toBe('rascunho');
  });
  it('two Enters in the same tick send once (ref guard)', () => {
    const say = vi.fn(() => new Promise(() => {}));
    const t = open({ say });
    fireEvent.change(t.input(), { target: { value: 'oi' } });
    act(() => {
      t.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      t.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(say).toHaveBeenCalledTimes(1);
  });
  it('the field is capped at twice the limit and shows a counter near/over it', () => {
    const t = open();
    fireEvent.change(t.input(), { target: { value: 'x'.repeat(50_000) } });
    expect(t.input().value).toHaveLength(40_000);
    expect(t.panel()!.textContent).toContain('40.000 / 20.000');
    fireEvent.change(t.input(), { target: { value: 'curto' } });
    expect(t.panel()!.textContent).not.toContain('/ 20.000');
  });
  it('Ctrl+J does nothing while a modal dialog is open', () => {
    const t = setup({ state: { ...initialState, conn: 'open', dialog: { kind: 'new_session' } } });
    ctrlJ();
    expect(t.panel()).toBeNull();
    t.rerender(<D {...t.props} state={{ ...initialState, conn: 'open' }} />);
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    ctrlJ();
    expect(t.panel()).toBeNull();
    modal.remove();
    ctrlJ();
    expect(t.panel()).not.toBeNull();
  });
  it('toggle has aria-controls pointing at the open panel', () => {
    const t = open();
    const id = t.toggle().getAttribute('aria-controls');
    expect(id).toBeTruthy();
    expect(document.getElementById(id!)).toBe(t.panel());
  });
  it('a hidden live region announces brain status changes while collapsed', () => {
    const t = setup();
    const live = () => t.container.querySelector('.jd-sr[role="status"]') as HTMLElement;
    expect(live()).not.toBeNull();
    t.rerender(<D {...t.props} state={run([push({ type: 'brain_status', status: 'thinking' })])} />);
    expect(live().textContent).toBe('Jarbas: pensando…');
    t.rerender(<D {...t.props} state={run([push({ type: 'brain_status', status: 'error', detail: 'Claude não está logado: rode `claude` e use /login' })])} />);
    expect(live().textContent).toBe('Jarbas: erro. O Claude não está logado.');
  });
  it('opening and closing the panel does not blank and re-announce an unchanged status (no repeated reading); a change made while open is read once on close', () => {
    const t = setup();
    const live = () => t.container.querySelector('.jd-sr[role="status"]') as HTMLElement;
    t.rerender(<D {...t.props} state={run([push({ type: 'brain_status', status: 'thinking' })])} />);
    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(live().textContent ?? ''));
    watch.observe(live(), { childList: true, characterData: true, subtree: true });
    fireEvent.click(t.toggle()); // open
    fireEvent.click(t.toggle()); // close
    return Promise.resolve().then(() => {
      watch.disconnect();
      expect(seen).toEqual([]);
      expect(live().textContent).toBe('Jarbas: pensando…');
    });
  });
});

describe('Dock: composer', () => {
  const open = (over: Partial<DockProps> = {}) => {
    const t = setup(over);
    fireEvent.click(t.toggle());
    return t;
  };
  it('Enter sends the raw text; while sending it is disabled; then "enviado", cleared, and the user line is recorded', async () => {
    let resolve!: (v: unknown) => void;
    const say = vi.fn(() => new Promise((r) => (resolve = r)));
    const t = open({ say });
    fireEvent.change(t.input(), { target: { value: '  diga oi\n em uma palavra ' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    expect(say).toHaveBeenCalledWith('  diga oi\n em uma palavra ');
    expect(t.input().disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Enviar' }) as HTMLButtonElement).disabled).toBe(true);
    // a second Enter while sending does nothing
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    expect(say).toHaveBeenCalledTimes(1);
    await act(async () => resolve(true));
    expect(t.props.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'ui:user_say', text: '  diga oi\n em uma palavra ' }));
    expect(t.input().value).toBe('');
    expect(t.input().disabled).toBe(false);
    expect(t.panel()!.textContent).toContain('Enviado');
    // the brain then fails: the green "Enviado" does not stay beside the error
    t.rerender(<D {...t.props} state={run([push({ type: 'brain_status', status: 'error', detail: 'x' })])} />);
    expect(t.panel()!.querySelector('.jd-state')!.textContent).toBe('');
  });
  it('Shift+Enter does not send (newline); IME composition does not send', () => {
    const t = open();
    fireEvent.change(t.input(), { target: { value: 'linha 1' } });
    fireEvent.keyDown(t.input(), { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(t.input(), { key: 'Enter', isComposing: true });
    expect(t.props.say).not.toHaveBeenCalled();
  });
  it('empty or whitespace-only text is not sent', () => {
    const t = open();
    fireEvent.change(t.input(), { target: { value: '  \n ' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    expect(t.props.say).not.toHaveBeenCalled();
  });
  it('text over 20 000 characters is refused with a message', () => {
    const t = open();
    fireEvent.change(t.input(), { target: { value: 'x'.repeat(20_001) } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    expect(t.props.say).not.toHaveBeenCalled();
    expect(t.panel()!.textContent).toMatch(/longa demais/);
  });
  it('a failed send shows the error, keeps the text and re-enables', async () => {
    const t = open({ say: vi.fn(() => Promise.reject(new Error('sem resposta do Jarbas (tempo esgotado)'))) });
    fireEvent.change(t.input(), { target: { value: 'oi' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    await flush();
    expect(t.panel()!.textContent).toContain('sem resposta do Jarbas');
    expect(t.input().value).toBe('oi');
    expect(t.input().disabled).toBe(false);
    expect((t.props.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0].type)).toEqual(['ui:user_say', 'ui:user_say_failed']);
  });
  it('"nova conversa" asks for confirmation; cancelar does nothing', () => {
    const t = open();
    fireEvent.click(screen.getByRole('button', { name: 'Nova conversa' }));
    expect(screen.getByText('Encerrar esta conversa? O Jarbas guarda um resumo e começa outra.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(t.props.newConversation).not.toHaveBeenCalled();
  });
  it('"Parar" exists only while thinking and sends brain_stop', async () => {
    const t = open();
    expect(screen.queryByRole('button', { name: 'Parar' })).toBeNull();
    t.rerender(<D {...t.props} state={run([push({ type: 'brain_status', status: 'thinking' })])} />);
    const stop = screen.getByRole('button', { name: 'Parar' }) as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    fireEvent.click(stop);
    await flush();
    expect(t.props.stop).toHaveBeenCalledTimes(1);
  });
});

describe('conversationActions', () => {
  it('brain_say, new_conversation and the deletions wait longer than main (a rotation may take 90 s); the others keep the default', () => {
    const waits: number[] = [];
    const api = { send: () => {}, on: (_cb: (m: MainToRenderer) => void) => () => {} };
    const a = conversationActions(createRpc(api, { schedule: (_fn, ms) => (waits.push(ms), () => {}) }));
    for (const p of [a.say('oi'), a.newConversation(), a.stop(), a.loadOlder(7), a.search('x'), a.deleteConversation('c1'), a.deleteAll()]) {
      void p.catch(() => {});
    }
    expect(waits[0]).toBeGreaterThan(120_000);
    expect(waits[1]).toBeGreaterThan(120_000);
    expect(waits.slice(2, 5)).toEqual([30_000, 30_000, 30_000]);
    expect(waits[5]).toBeGreaterThan(120_000);
    expect(waits[6]).toBeGreaterThan(120_000);
  });
  it('sends the conversation requests over the IPC channel', () => {
    const sent: RendererToMainInput[] = [];
    const api = { send: (m: RendererToMainInput) => void sent.push(m), on: (_cb: (m: MainToRenderer) => void) => () => {} };
    const a = conversationActions(createRpc(api));
    for (const p of [a.say(' oi\n'), a.newConversation(), a.stop(), a.loadOlder(7), a.search('café'), a.deleteConversation('c1'), a.deleteAll()]) {
      void p.catch(() => {});
    }
    expect(sent.map((m) => (m.type === 'request' ? m.req : m))).toEqual([
      { type: 'brain_say', text: ' oi\n' },
      { type: 'new_conversation' },
      { type: 'brain_stop' },
      { type: 'list_messages', before: 7, limit: 50 },
      { type: 'search_messages', query: 'café', limit: 20 },
      { type: 'delete_conversation', id: 'c1' },
      { type: 'delete_all_history' },
    ]);
  });
  it('search validates the answer', async () => {
    let listener: ((m: MainToRenderer) => void) | undefined;
    const api = {
      send: (m: RendererToMainInput) => {
        if (m.type === 'request') queueMicrotask(() => listener?.({ type: 'response', id: m.id, ok: true, result: { hits: 'nope' } } as MainToRenderer));
      },
      on: (cb: (m: MainToRenderer) => void) => {
        listener = cb;
        return () => {};
      },
    };
    await expect(conversationActions(createRpc(api)).search('x')).rejects.toThrow(/^resposta inválida$/);
  });
});

describe('Dock: history (Plan 3M-1)', () => {
  const open = (over: Partial<TestProps> = {}) => {
    const t = setup(over);
    fireEvent.click(t.toggle());
    return t;
  };
  const m = (id: number, role: 'user' | 'jarbas', text: string, conversationId = 'c2') => ({ id, conversationId, ts: Date.UTC(2026, 9, 2, 12), role, text });
  const info = (id: string, over: Record<string, unknown> = {}) => ({ id, startedAt: 1, endedAt: null, endReason: null, summary: null, ...over });
  const loaded = (messages: ReturnType<typeof m>[], conversations: ReturnType<typeof info>[], hasMore = false) =>
    run([{ type: 'ui:history_loaded', page: { messages, conversations, current: info('c2'), hasMore } as never }]);

  it('a divider shows the end of a conversation with its summary collapsed', () => {
    const state = loaded([m(1, 'user', 'a', 'c1'), m(2, 'user', 'b')], [info('c1', { endedAt: Date.UTC(2026, 9, 2, 13), endReason: 'daily', summary: 'Objetivo: testar' }), info('c2')]);
    const t = open({ state });
    const divider = t.panel()!.querySelector('.jd-divider')!;
    expect(divider.querySelector('summary')!.textContent).toContain('virada das 4h');
    expect((divider.querySelector('details') as HTMLDetailsElement).open).toBe(false);
    expect(divider.textContent).toContain('Objetivo: testar');
  });

  it('the separator role is on its own empty element; the summary stays reachable', () => {
    const state = loaded([m(1, 'user', 'a', 'c1'), m(2, 'user', 'b')], [info('c1', { endedAt: Date.UTC(2026, 9, 2, 13), endReason: 'daily', summary: 'x' }), info('c2')]);
    const t = open({ state });
    const sep = screen.getByRole('separator', { name: /^Conversa encerrada em / });
    expect(sep.childNodes).toHaveLength(0);
    const summary = t.panel()!.querySelector('.jd-divider summary')!;
    expect(summary.closest('[role="separator"], hr')).toBeNull();
  });

  it('a divider without a summary says so; a summary is text', () => {
    const state = loaded(
      [m(1, 'user', 'a', 'c0'), m(2, 'user', 'a', 'c1'), m(3, 'user', 'b')],
      [info('c0', { endedAt: 5, endReason: 'manual', summary: null }), info('c1', { endedAt: 6, endReason: 'context', summary: '<img src=x onerror=1>' }), info('c2')],
    );
    const t = open({ state });
    const [d0, d1] = [...t.panel()!.querySelectorAll('.jd-divider')];
    expect(d0!.textContent).toContain('nova conversa');
    expect(d0!.textContent).toContain('sem resumo');
    expect(d1!.textContent).toContain('contexto cheio');
    expect(d1!.querySelector('img')).toBeNull();
    expect(d1!.textContent).toContain('<img src=x onerror=1>');
  });

  it('"carregar anteriores" asks for the page before the oldest message and prepends it', async () => {
    const page = { messages: [m(1, 'user', 'antiga')], conversations: [info('c2')], current: info('c2'), hasMore: false };
    const t = open({ state: loaded([m(5, 'user', 'nova')], [info('c2')], true), loadOlder: vi.fn(() => Promise.resolve(page)) });
    fireEvent.click(screen.getByRole('button', { name: 'carregar anteriores' }));
    await flush();
    expect(t.props.loadOlder).toHaveBeenCalledWith(5);
    expect(t.props.dispatch).toHaveBeenCalledWith({ type: 'ui:history_prepended', page });
  });

  it('scrolling to the top loads older messages one page at a time; a failure is shown', async () => {
    let reject!: (e: unknown) => void;
    const t = open({ state: loaded([m(5, 'user', 'nova')], [info('c2')], true), loadOlder: vi.fn(() => new Promise((_r, j) => (reject = j))) });
    const list = t.panel()!.querySelector('.jd-list') as HTMLElement;
    list.scrollTop = 0;
    fireEvent.scroll(list);
    fireEvent.scroll(list);
    expect(t.props.loadOlder).toHaveBeenCalledTimes(1);
    expect(t.panel()!.textContent).toContain('carregando mensagens anteriores…');
    await act(async () => reject(new Error('sem resposta')));
    expect(t.panel()!.textContent).toContain('Não foi possível carregar: sem resposta');
  });

  it('a malformed page is not dispatched', async () => {
    const t = open({ state: loaded([m(5, 'user', 'nova')], [info('c2')], true), loadOlder: vi.fn(() => Promise.resolve({ messages: 'x' })) });
    fireEvent.click(screen.getByRole('button', { name: 'carregar anteriores' }));
    await flush();
    expect((t.props.dispatch as ReturnType<typeof vi.fn>).mock.calls).toEqual([]);
  });

  it('without older messages there is no "carregar anteriores"', () => {
    open({ state: loaded([m(5, 'user', 'nova')], [info('c2')], false) });
    expect(screen.queryByRole('button', { name: 'carregar anteriores' })).toBeNull();
  });

  it('search shows the hits as text, and "voltar à conversa" returns', async () => {
    const t = open({ search: vi.fn(() => Promise.resolve({ hits: [{ message: m(3, 'jarbas', 'o <b>avião</b>'), conversation: info('c2') }] })) });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar no histórico' }), { target: { value: 'aviao' } });
    fireEvent.submit(screen.getByRole('search'));
    await flush();
    expect(t.props.search).toHaveBeenCalledWith('aviao');
    const results = screen.getByRole('region', { name: /Resultados da busca/ });
    expect(results.textContent).toContain('o <b>avião</b>');
    expect(results.querySelector('b')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Voltar à conversa' }));
    expect(screen.queryByRole('region', { name: /Resultados da busca/ })).toBeNull();
  });

  it('a failed search shows the error; a blank query is not sent', async () => {
    const t = open({ search: vi.fn(() => Promise.reject(new Error('busca indisponível'))) });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar no histórico' }), { target: { value: '   ' } });
    fireEvent.submit(screen.getByRole('search'));
    expect(t.props.search).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar no histórico' }), { target: { value: 'x' } });
    fireEvent.submit(screen.getByRole('search'));
    await flush();
    expect(screen.getByRole('region', { name: /Resultados da busca/ }).textContent).toContain('Falhou: busca indisponível');
  });

  it('"Apagar esta conversa" and "Apagar todo o histórico" ask first', async () => {
    const t = open({ state: loaded([m(1, 'user', 'a')], [info('c2')]) });
    fireEvent.click(screen.getByRole('button', { name: 'Mais ações' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Apagar esta conversa' }));
    expect(t.props.deleteConversation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apagar' }), { detail: 1 });
    await flush();
    expect(t.props.deleteConversation).toHaveBeenCalledWith('c2');
    fireEvent.click(screen.getByRole('button', { name: 'Mais ações' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Apagar todo o histórico' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apagar' }), { detail: 1 });
    await flush();
    expect(t.props.deleteAll).toHaveBeenCalledTimes(1);
  });

  it('next to the deletions, says that the brain\'s Claude CLI keeps its own transcripts outside the Jarbas (F1)', () => {
    open({ state: loaded([m(1, 'user', 'a')], [info('c2')]) });
    fireEvent.click(screen.getByRole('button', { name: 'Mais ações' }));
    const note = screen.getByRole('note');
    expect(note.textContent).toBe(CLI_TRANSCRIPTS_NOTE);
    // the note sits outside role="menu" (a menu owns only menuitems) and describes it
    expect(screen.getByRole('menu').contains(note)).toBe(false);
    expect(screen.getByRole('menu').getAttribute('aria-describedby')).toBe(note.id);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Apagar todo o histórico' }));
    expect(screen.getByRole('alertdialog', { name: 'Confirmar exclusão' }).textContent).toContain(CLI_TRANSCRIPTS_NOTE);
  });

  it('the "⋯" menu works from the keyboard: arrows move, Escape closes it (not the panel), a click outside closes it', () => {
    open({ state: loaded([m(1, 'user', 'a')], [info('c2')]) });
    const button = screen.getByRole('button', { name: 'Mais ações' });
    const item = (name: string) => screen.getByRole('menuitem', { name });
    fireEvent.click(button); // Enter / Space: detail 0
    expect(document.activeElement).toBe(item('Apagar esta conversa'));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(item('Apagar todo o histórico'));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(item('Apagar esta conversa'));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(screen.getByRole('log')).toBeTruthy();
    fireEvent.keyDown(button, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(item('Apagar todo o histórico'));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(button, { detail: 1 });
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('log')).toBeTruthy();
  });

  it('"apagar" acts only on a real single mouse click: a keyboard click or a double-click does nothing', async () => {
    const t = open({ state: loaded([m(1, 'user', 'a')], [info('c2')]) });
    fireEvent.click(screen.getByRole('button', { name: 'Mais ações' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Apagar todo o histórico' }));
    const apagar = screen.getByRole('button', { name: 'Apagar' });
    fireEvent.click(apagar); // Enter / Space: a click with detail 0
    fireEvent.click(apagar, { detail: 2 }); // the second click of a double-click on the menu item
    await flush();
    expect(t.props.deleteAll).not.toHaveBeenCalled();
    expect(t.props.deleteConversation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByRole('button', { name: 'Apagar' })).toBeNull();
  });

  it('a failed deletion keeps the confirmation and shows the error', async () => {
    open({ state: loaded([m(1, 'user', 'a')], [info('c2')]), deleteAll: vi.fn(() => Promise.reject(new Error('negado'))) });
    fireEvent.click(screen.getByRole('button', { name: 'Mais ações' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Apagar todo o histórico' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apagar' }), { detail: 1 });
    await flush();
    expect(screen.getByText('Falhou: negado')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Apagar' })).toBeTruthy();
  });

  it('a rotation between choosing "Apagar esta conversa" and "apagar" deletes nothing and closes the confirmation', async () => {
    const s = loaded([m(1, 'user', 'a')], [info('c2')]);
    const t = open({ state: s });
    fireEvent.click(screen.getByRole('button', { name: 'Mais ações' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Apagar esta conversa' }));
    const apagar = screen.getByRole('button', { name: 'Apagar' });
    t.rerender(<D {...t.props} state={{ ...s, history: { ...s.history, currentConversationId: 'c3' } }} />);
    fireEvent.click(apagar, { detail: 1 });
    await flush();
    expect(t.props.deleteConversation).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Apagar' })).toBeNull();
    // the conversation closing without a new one (no open conversation) also closes it
    fireEvent.click(screen.getByRole('button', { name: 'Mais ações' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Apagar esta conversa' }));
    const { currentConversationId: _c, ...none } = s.history;
    t.rerender(<D {...t.props} state={{ ...s, history: none }} />);
    expect(screen.queryByRole('button', { name: 'Apagar' })).toBeNull();
    expect(t.props.deleteConversation).not.toHaveBeenCalled();
  });

  it('the confirmation takes the focus when it opens', () => {
    open({ state: loaded([m(1, 'user', 'a')], [info('c2')]) });
    fireEvent.click(screen.getByRole('button', { name: 'Mais ações' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Apagar todo o histórico' }));
    expect(document.activeElement).toBe(screen.getByRole('alertdialog', { name: 'Confirmar exclusão' }));
  });

  it('after "Apagar todo o histórico" the shown search results are cleared', async () => {
    open({ search: vi.fn(() => Promise.resolve({ hits: [{ message: m(3, 'jarbas', 'antiga'), conversation: info('c2') }] })) });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar no histórico' }), { target: { value: 'antiga' } });
    fireEvent.submit(screen.getByRole('search'));
    await flush();
    expect(screen.getByRole('region', { name: /Resultados da busca/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mais ações' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Apagar todo o histórico' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apagar' }), { detail: 1 });
    await flush();
    expect(screen.queryByRole('region', { name: /Resultados da busca/ })).toBeNull();
  });

  it('without an open conversation, "Apagar esta conversa" is disabled', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Mais ações' }));
    expect((screen.getByRole('menuitem', { name: 'Apagar esta conversa' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a typed "confirmo N" answered by the daemon becomes a system notice tied to that line', async () => {
    const t = open({ say: vi.fn(() => Promise.resolve({ notice: 'proposta #2 aprovada' })) });
    fireEvent.change(t.input(), { target: { value: 'confirmo 2' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    await flush();
    const calls = (t.props.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    const say = calls.find((a) => a.type === 'ui:user_say');
    expect(calls).toContainEqual({ type: 'ui:notice', text: 'proposta #2 aprovada', ref: say.ref });
  });

  it('"Memórias" opens the memories dialog', () => {
    const t = open();
    fireEvent.click(screen.getByRole('button', { name: 'Memórias' }));
    expect(t.props.openMemories).toHaveBeenCalledTimes(1);
  });

  it('during a rotation the caption reads "organizando a memória…"', () => {
    const t = setup({ state: run([{ type: 'ui:user_say', text: 'oi', at: 1 }, push({ type: 'brain_status', status: 'thinking', detail: 'organizando a memória…' })]) });
    expect(t.bar().querySelector('.jd-cap-notice')?.textContent).toBe('organizando a memória…');
  });
});

describe('Lote A: brain errors with an action, one pinned notice, grouped failures', () => {
  const open = (over: Partial<TestProps> = {}) => {
    const t = setup(over);
    fireEvent.click(t.toggle());
    return t;
  };
  const errorState = (detail: string) => run([push({ type: 'brain_status', status: 'error', detail })]);

  it('a brain error that is fixed in the Cérebro screen offers "Abrir Cérebro", which opens it', () => {
    const openBrain = vi.fn();
    const t = open({ state: errorState('chave da API recusada: confira a chave em Menu → Capacidades → Cérebro'), openBrain });
    const alert = t.panel()!.querySelector('.jd-err')!;
    expect(alert.textContent).toContain('O provedor recusou a chave da API.');
    fireEvent.click(screen.getByRole('button', { name: 'Abrir Cérebro' }));
    expect(openBrain).toHaveBeenCalledTimes(1);
  });

  it('an error that waiting fixes has no Abrir Cérebro button', () => {
    open({ state: errorState('limite de uso do Claude atingido; tente mais tarde'), openBrain: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Abrir Cérebro' })).toBeNull();
  });

  it('a send refused for a CONFIGURATION reason is no bubble: one pinned notice, however many attempts, and the text stays in the draft', async () => {
    const t = open({ say: vi.fn(() => Promise.reject(new Error('escolha o modelo: abra Menu → Capacidades → Cérebro'))), openBrain: vi.fn() });
    fireEvent.change(t.input(), { target: { value: 'oi' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    await flush();
    const dispatched = (t.props.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(dispatched.map((a) => a.type)).toEqual(['ui:user_say', 'ui:user_say_blocked']);
    expect(t.input().value).toBe('oi');
    // through the reducer: no bubble, a single notice at the top
    let s = run([]);
    for (let i = 0; i < 3; i++) {
      s = reduce(s, { type: 'ui:user_say', text: 'oi', at: i + 1, ref: `say:${i}` });
      s = reduce(s, { type: 'ui:user_say_blocked', ref: `say:${i}`, detail: 'escolha o modelo: abra Menu → Capacidades → Cérebro' });
    }
    expect(s.conversation.filter((c) => c.kind === 'user')).toHaveLength(0);
    cleanup();
    const t2 = open({ state: s, openBrain: vi.fn(), sendBlock: s.sendBlock!.detail });
    expect(t2.panel()!.querySelectorAll('[data-ui="send-block"]')).toHaveLength(1);
  });

  it('the pinned notice shows the reason and "Abrir Cérebro"; a send that works clears it', () => {
    let s = reduce(reduce(run([]), { type: 'ui:user_say', text: 'oi', at: 1, ref: 'r1' }), { type: 'ui:user_say_blocked', ref: 'r1', detail: 'salve a chave do OpenRouter antes de usar este cérebro' });
    const openBrain = vi.fn();
    const t = open({ state: s, openBrain, sendBlock: s.sendBlock!.detail });
    const pinned = t.panel()!.querySelector('[data-ui="send-block"]')!;
    expect(pinned.textContent).toContain('Falta a chave da API.');
    fireEvent.click(screen.getByRole('button', { name: 'Abrir Cérebro' }));
    expect(openBrain).toHaveBeenCalled();
    s = reduce(s, { type: 'ui:send_ok' });
    expect(s.sendBlock).toBeUndefined();
    t.rerender(<D {...t.props} state={s} sendBlock={undefined} />);
    expect(t.panel()!.querySelector('[data-ui="send-block"]')).toBeNull();
  });

  it('a transient failure still makes the "não enviado" bubble, and a success sends ui:send_ok', async () => {
    const t = open({ say: vi.fn(() => Promise.reject(new Error('sem resposta do Jarbas (tempo esgotado)'))) });
    fireEvent.change(t.input(), { target: { value: 'oi' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    await flush();
    expect((t.props.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0].type)).toEqual(['ui:user_say', 'ui:user_say_failed']);
    cleanup();
    const ok = open();
    fireEvent.change(ok.input(), { target: { value: 'oi' } });
    fireEvent.keyDown(ok.input(), { key: 'Enter' });
    await flush();
    expect((ok.props.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0].type)).toContain('ui:send_ok');
  });

  it('two or more failed typed lines are one group "N mensagens não enviadas", and Reenviar sends them again in order', async () => {
    const say = vi.fn((_text: string) => Promise.resolve(true));
    let s = run([]);
    for (const [i, text] of ['primeira', 'segunda', 'terceira'].entries()) {
      s = reduce(s, { type: 'ui:user_say', text, at: i + 1, ref: `r${i}` });
      s = reduce(s, { type: 'ui:user_say_failed', ref: `r${i}` });
    }
    const t = open({ state: s, say });
    const group = t.panel()!.querySelector('.jd-failed-group')!;
    expect(group.textContent).toContain('3 mensagens não enviadas');
    expect(t.panel()!.querySelectorAll('.jd-failed-tag')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Reenviar' }));
    await flush();
    expect(say.mock.calls.map((c) => c[0])).toEqual(['primeira', 'segunda', 'terceira']);
    const dispatched = (t.props.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(dispatched.filter((a) => a.type === 'ui:user_say').map((a) => a.text)).toEqual(['primeira', 'segunda', 'terceira']);
  });

  it('Reenviar stops at the first line that fails again', async () => {
    const say = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('sem resposta do Jarbas (tempo esgotado)'));
    let s = run([]);
    for (const [i, text] of ['a', 'b', 'c'].entries()) s = reduce(reduce(s, { type: 'ui:user_say', text, at: i + 1, ref: `r${i}` }), { type: 'ui:user_say_failed', ref: `r${i}` });
    const t = open({ state: s, say });
    fireEvent.click(screen.getByRole('button', { name: 'Reenviar' }));
    await flush();
    expect(say.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  });

  it('a single failed line and failed spoken lines keep their own bubble (never grouped, never resent as typed)', () => {
    let s = reduce(reduce(run([]), { type: 'ui:user_say', text: 'só uma', at: 1, ref: 'r1' }), { type: 'ui:user_say_failed', ref: 'r1' });
    const t = open({ state: s });
    expect(t.panel()!.querySelector('.jd-failed-group')).toBeNull();
    expect(t.panel()!.querySelectorAll('.jd-msg.me.jd-failed')).toHaveLength(1);
    cleanup();
    s = run([]);
    s = reduce(s, { type: 'voice_utterance', ref: 'v1', text: 'voz um' } as unknown as UiAction);
    s = reduce(s, { type: 'voice_utterance', ref: 'v2', text: 'voz dois' } as unknown as UiAction);
    s = reduce(reduce(s, { type: 'voice_utterance_result', ref: 'v1', ok: false } as unknown as UiAction), { type: 'voice_utterance_result', ref: 'v2', ok: false } as unknown as UiAction);
    const t2 = open({ state: s });
    expect(t2.panel()!.querySelector('.jd-failed-group')).toBeNull();
    expect(t2.panel()!.querySelectorAll('.jd-msg.me.jd-failed')).toHaveLength(2);
  });

  it('a spoken line the brain cannot take for a configuration reason is no bubble either: the same pinned notice', () => {
    let s = reduce(run([]), { type: 'voice_utterance', ref: 'v1', text: 'abre o terminal' } as unknown as UiAction);
    s = reduce(s, { type: 'voice_utterance_result', ref: 'v1', ok: false, error: 'escolha o modelo: abra Menu → Capacidades → Cérebro' } as unknown as UiAction);
    expect(s.conversation.filter((c) => c.kind === 'user')).toHaveLength(0);
    expect(s.sendBlock?.detail).toBe('escolha o modelo: abra Menu → Capacidades → Cérebro');
    // a transient voice failure keeps its bubble
    let s2 = reduce(run([]), { type: 'voice_utterance', ref: 'v1', text: 'abre o terminal' } as unknown as UiAction);
    s2 = reduce(s2, { type: 'voice_utterance_result', ref: 'v1', ok: false, error: 'sem resposta do Jarbas (tempo esgotado)' } as unknown as UiAction);
    expect(s2.conversation.filter((c) => c.kind === 'user' && c.failed)).toHaveLength(1);
    expect(s2.sendBlock).toBeUndefined();
  });

  it('the brain working again (thinking) clears the pinned notice', () => {
    let s = reduce(reduce(run([]), { type: 'ui:user_say', text: 'oi', at: 1, ref: 'r1' }), { type: 'ui:user_say_blocked', ref: 'r1', detail: 'escolha o modelo: abra Menu → Capacidades → Cérebro' });
    expect(s.sendBlock).toBeDefined();
    s = run([push({ type: 'brain_status', status: 'thinking' })], s);
    expect(s.sendBlock).toBeUndefined();
  });
});

describe('Dock: "Usar" (O que pedir / Primeiros passos) fills the message box without sending', () => {
  it('opens the panel, puts the text in the box and focuses it; nothing is sent', async () => {
    const t = setup();
    expect(t.panel()).toBeNull();
    vi.useFakeTimers();
    await act(async () => void (await boxCompose.use('Lista as minhas tarefas')));
    await act(async () => void vi.advanceTimersByTime(0));
    vi.useRealTimers();
    expect(t.panel()).not.toBeNull();
    expect(t.input().value).toBe('Lista as minhas tarefas');
    expect(document.activeElement).toBe(t.input());
    expect(t.props.say).not.toHaveBeenCalled();
    expect(t.props.dispatch).not.toHaveBeenCalled();
  });

  it('what is already typed stays: the example goes after it, on a new line; the caret ends at the end', async () => {
    const t = setup();
    fireEvent.click(t.toggle());
    fireEvent.change(t.input(), { target: { value: 'primeiro' } });
    vi.useFakeTimers();
    await act(async () => void (await boxCompose.use('segundo')));
    await act(async () => void vi.advanceTimersByTime(0));
    vi.useRealTimers();
    expect(t.input().value).toBe('primeiro\nsegundo');
    expect(t.input().selectionStart).toBe('primeiro\nsegundo'.length);
    expect(t.props.say).not.toHaveBeenCalled();
  });

  it('ignores an event whose detail is not a text', async () => {
    const t = setup();
    act(() => void window.dispatchEvent(new CustomEvent(COMPOSE_EVENT, { detail: { text: 'x' } })));
    act(() => void window.dispatchEvent(new CustomEvent(COMPOSE_EVENT, { detail: '   ' })));
    expect(t.panel()).toBeNull();
  });
});
