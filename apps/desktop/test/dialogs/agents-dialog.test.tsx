// @vitest-environment jsdom
import { BRIDGE_TEXT_MAX, type BridgeWait, type HermesAskResult } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridgeActions, type BridgeActions } from '../../src/renderer/bridges/actions';
import { AgentsDialog } from '../../src/renderer/dialogs/Agents';
import { createRpc, LONG_RPC_MS } from '../../src/renderer/rpc';
import { type JarbasApi, type MainToRenderer, RendererToMain, type RendererToMainInput } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const wait = (patch: Partial<BridgeWait> = {}): BridgeWait => ({ id: 'w1', bridge: 'hermes', target: 'trabalho', origin: 'user', state: 'waiting', startedAt: Date.now(), limitMs: 80_000, ...patch });
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

interface MountOptions {
  actions?: Partial<BridgeActions>;
  trustedOnly?: boolean;
}

/** The dialog with fake actions; `ask` stays pending until the test settles it. */
async function mount(o: MountOptions = {}) {
  let push: (w: BridgeWait) => void = () => {};
  const pending: { resolve(r: HermesAskResult): void; reject(e: Error): void }[] = [];
  const off = vi.fn();
  const waits = vi.fn(async (): Promise<BridgeWait[]> => []);
  const actions = {
    state: vi.fn(async () => ({ hermes: { available: true, version: '0.23.0' } })),
    profiles: vi.fn(async () => [
      { name: 'trabalho', label: 'Trabalho', model: 'sonnet' },
      { name: 'casa', label: 'Casa' },
    ]),
    sessions: vi.fn(async (p: string) => (p === 'trabalho' ? [{ id: 'abc123', label: 'Relatório' }] : [{ id: 'xyz789', label: 'Compras' }])),
    ask: vi.fn(() => new Promise<HermesAskResult>((resolve, reject) => pending.push({ resolve, reject }))),
    waits,
    cancel: vi.fn(async () => {}),
    grokStatus: vi.fn(),
    grokSet: vi.fn(),
    grokSetKey: vi.fn(),
    grokSend: vi.fn(),
    grokReplies: vi.fn(),
    grokRead: vi.fn(),
    onGrokReply: vi.fn(() => () => {}),
    museStatus: vi.fn(),
    museEnable: vi.fn(),
    museAsk: vi.fn(),
    onWait: vi.fn((cb: (w: BridgeWait) => void) => {
      push = cb;
      return off;
    }),
    ...o.actions,
  } satisfies BridgeActions;
  const onClose = vi.fn();
  const r = render(<AgentsDialog actions={actions} onClose={onClose} trustedOnly={o.trustedOnly ?? false} />);
  await flush();
  const settle = async (fn: () => void) => {
    await act(async () => fn());
    await flush();
  };
  return {
    actions,
    waits,
    onClose,
    off,
    ...r,
    push: (w: BridgeWait) => settle(() => push(w)),
    answer: (res: Partial<HermesAskResult> = {}) => settle(() => pending.shift()!.resolve({ reply: 'ok', continued: false, ...res })),
    refuse: (message: string) => settle(() => pending.shift()!.reject(new Error(message))),
  };
}

const btn = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const box = () => screen.getByLabelText('Pergunta') as HTMLTextAreaElement;
const profile = () => screen.getByLabelText('Perfil') as HTMLSelectElement;
const session = () => screen.getByLabelText('Sessão') as HTMLSelectElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const click = async (el: HTMLElement, detail = 1) => {
  fireEvent.click(el, { detail });
  await flush();
};
const options = (s: HTMLSelectElement) => [...s.options].map((o) => o.textContent);

describe('Outros agentes: Hermes', () => {
  it('lists the version, the profiles and the sessions, and says where the text will go', async () => {
    const t = await mount();
    expect(screen.getByRole('dialog', { name: 'Outros agentes' })).toBeTruthy();
    expect(screen.getByText('Versão 0.23.0')).toBeTruthy();
    expect(options(profile())).toEqual(['Trabalho · sonnet', 'Casa']);
    expect(options(session())).toEqual(['Conversa nova', 'Continuar a anterior', 'Relatório (abc123)']);
    expect(screen.getByText(/perfil Trabalho \(trabalho\), em uma conversa nova\./)).toBeTruthy();
    fireEvent.change(session(), { target: { value: 'abc123' } });
    expect(screen.getByText(/na sessão Relatório \(abc123\)\./)).toBeTruthy();
    fireEvent.change(profile(), { target: { value: 'casa' } });
    await flush();
    expect(session().value).toBe('nova');
    expect(options(session())).toEqual(['Conversa nova', 'Continuar a anterior', 'Compras (xyz789)']);
    expect(t.actions.ask).not.toHaveBeenCalled();
  });

  it('says why Hermes is unavailable, shows no form, and can check again', async () => {
    const state = vi.fn().mockResolvedValueOnce({ hermes: { available: false, reason: 'O Hermes não está instalado neste computador.' } }).mockResolvedValue({ hermes: { available: true } });
    const t = await mount({ actions: { state } });
    expect(screen.getByText('O Hermes não está pronto')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('O Hermes não está instalado neste computador.');
    expect(screen.getByText(/Confira se o Hermes está instalado/)).toBeTruthy();
    expect(screen.queryByLabelText('Pergunta')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Enviar' })).toBeNull();
    expect(t.actions.profiles).not.toHaveBeenCalled();
    await click(btn('Verificar de novo'));
    expect(box()).toBeTruthy();
  });

  it('shows a refused list as its fixed message', async () => {
    await mount({ actions: { profiles: vi.fn(async () => Promise.reject(new Error('Não consegui falar com o Hermes.'))) } });
    expect(screen.getByRole('alert').textContent).toBe('Não consegui falar com o Hermes.');
    expect(btn('Verificar de novo')).toBeTruthy();
  });

  it(`sends exactly ${BRIDGE_TEXT_MAX} characters and refuses one more`, async () => {
    const t = await mount();
    expect(btn('Enviar').disabled).toBe(true);
    type('  \n  ');
    expect(btn('Enviar').disabled).toBe(true);
    type('a'.repeat(BRIDGE_TEXT_MAX + 1));
    expect(screen.getByText(`${BRIDGE_TEXT_MAX + 1} de ${BRIDGE_TEXT_MAX} caracteres: texto longo demais`)).toBeTruthy();
    expect(box().getAttribute('aria-invalid')).toBe('true');
    expect(btn('Enviar').disabled).toBe(true);
    type('a'.repeat(BRIDGE_TEXT_MAX));
    expect(btn('Enviar').disabled).toBe(false);
    await click(btn('Enviar'));
    expect(t.actions.ask).toHaveBeenCalledWith('trabalho', 'a'.repeat(BRIDGE_TEXT_MAX), 'nova');
  });

  it('sends several lines as typed, once, and not from a synthetic click', async () => {
    const synthetic = await mount({ trustedOnly: true });
    type('oi');
    await click(btn('Enviar'));
    expect(synthetic.actions.ask).not.toHaveBeenCalled();
    cleanup();

    const t = await mount();
    type('linha 1\nlinha 2\n\nlinha 4');
    fireEvent.click(btn('Enviar'), { detail: 1 });
    fireEvent.click(btn('Enviar'), { detail: 2 });
    await flush();
    expect(t.actions.ask).toHaveBeenCalledTimes(1);
    expect(t.actions.ask).toHaveBeenCalledWith('trabalho', 'linha 1\nlinha 2\n\nlinha 4', 'nova');
  });

  it('holds the dialog while waiting, counts the time, and continues the answered session next', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const t = await mount();
    type('qual o status?');
    await click(btn('Enviar'));
    await t.push(wait());
    expect(screen.getByText('Pergunta enviada ao Hermes; a resposta ainda não chegou.')).toBeTruthy();
    expect(document.querySelector('.jdlg-pending')!.textContent).toContain('limite de 80 s');
    await act(async () => void vi.advanceTimersByTime(12_000));
    expect(document.querySelector('.jdlg-pending')!.textContent).toContain('12 s');
    expect(btn('Enviar').disabled).toBe(true);
    expect(btn('Fechar').disabled).toBe(true);
    expect(profile().disabled).toBe(true);
    expect(box().readOnly).toBe(true);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(t.onClose).not.toHaveBeenCalled();

    await t.push(wait({ state: 'done' }));
    await t.answer({ reply: 'tudo certo', sessionId: 'novo456' });
    expect(document.querySelector('.jdlg-pending')).toBeNull();
    expect((screen.getByLabelText('Resposta do Hermes (texto de fora)') as HTMLTextAreaElement).value).toBe('tudo certo');
    expect(session().value).toBe('novo456');
    expect(box().value).toBe('');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(t.onClose).toHaveBeenCalledTimes(1);
    type('e agora?');
    await click(btn('Enviar'));
    expect(t.actions.ask).toHaveBeenLastCalledWith('trabalho', 'e agora?', 'novo456');
  });

  it('continues "a anterior" when the answer brings no session id', async () => {
    const t = await mount();
    type('oi');
    await click(btn('Enviar'));
    await t.answer();
    expect(session().value).toBe('anterior');
  });

  it('cancels the wait named by the push, keeps the text and says it was cancelled', async () => {
    const t = await mount();
    type('demorado');
    await click(btn('Enviar'));
    // another origin's wait is not ours
    await t.push(wait({ id: 'cerebro', origin: 'brain' }));
    await t.push(wait({ id: 'w9' }));
    await click(btn('Cancelar'));
    expect(t.actions.cancel).toHaveBeenCalledWith('w9');
    await t.refuse('Pergunta ao Hermes cancelada.');
    expect(screen.getByText('Pergunta cancelada.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(box().value).toBe('demorado');
    expect(btn('Enviar').disabled).toBe(false);
  });

  it('asks the daemon for the wait when its push did not arrive yet', async () => {
    const t = await mount();
    type('oi');
    await click(btn('Enviar'));
    t.waits.mockResolvedValueOnce([wait({ id: 'w7' })]);
    await click(btn('Cancelar'));
    expect(t.actions.cancel).toHaveBeenCalledWith('w7');
  });

  it('keeps the text after a timeout and offers a new conversation when a previous one was asked for', async () => {
    const t = await mount();
    fireEvent.change(session(), { target: { value: 'anterior' } });
    type('cadê?');
    await click(btn('Enviar'));
    await t.refuse('Não achei a conversa anterior deste perfil.');
    expect(screen.getByRole('alert').textContent).toBe('Não achei a conversa anterior deste perfil.');
    expect(box().value).toBe('cadê?');
    await click(btn('Usar conversa nova'));
    expect(session().value).toBe('nova');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(t.actions.ask).toHaveBeenCalledTimes(1);

    await click(btn('Enviar'));
    await t.refuse('O Hermes demorou demais para responder.');
    expect(screen.getByRole('alert').textContent).toBe('O Hermes demorou demais para responder.');
    expect(screen.queryByRole('button', { name: 'Usar conversa nova' })).toBeNull();
    expect(box().value).toBe('cadê?');
  });

  it('shows a wait left from an earlier opening: no new send, cancel works, and the dialog may close', async () => {
    const t = await mount({ actions: { waits: vi.fn(async () => [wait({ id: 'velha' })]) } });
    type('outra');
    expect(btn('Enviar').disabled).toBe(true);
    expect(btn('Fechar').disabled).toBe(false);
    await click(btn('Cancelar'));
    expect(t.actions.cancel).toHaveBeenCalledWith('velha');
    await t.push(wait({ id: 'velha', state: 'done' }));
    expect(screen.getByText(/A resposta ficou na sessão do Hermes/)).toBeTruthy();
    expect(btn('Enviar').disabled).toBe(false);
  });

  it('shows hostile labels and replies as plain sanitized text', async () => {
    const hostile = '<img src=x onerror=alert(1)>\u202Eevil\u200B\u0007\u001b[31m [a](http://x)';
    const t = await mount({
      actions: {
        profiles: vi.fn(async () => [{ name: 'trabalho', label: hostile, model: hostile.slice(0, 80) }]),
        sessions: vi.fn(async () => [{ id: 'abc123', label: hostile }]),
      },
    });
    const clean = '<img src=x onerror=alert(1)>evil [a](http://x)';
    expect(options(profile())).toEqual([`${clean} · ${clean}`]);
    expect(options(session())[2]).toBe(`${clean} (abc123)`);
    type('oi');
    await click(btn('Enviar'));
    await t.answer({ reply: `${hostile}\r\nsegunda <script>x</script>\u2066` });
    const reply = screen.getByLabelText('Resposta do Hermes (texto de fora)') as HTMLTextAreaElement;
    expect(reply.value).toBe(`${clean}\nsegunda <script>x</script>`);
    expect(reply.readOnly).toBe(true);
    expect(document.querySelector('img, script, a')).toBeNull();
  });

  it('brings the answer into view and announces it', async () => {
    const t = await mount();
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    type('oi');
    await click(btn('Enviar'));
    await t.answer({ reply: 'pronto' });
    expect(screen.getByText('Resposta chegou.').getAttribute('role')).toBe('status');
    expect(scroll).toHaveBeenCalled();
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('copies the answer from the dialog itself', async () => {
    const t = await mount();
    const exec = vi.fn(() => true);
    document.execCommand = exec;
    type('oi');
    await click(btn('Enviar'));
    await t.answer({ reply: 'copie isto' });
    await click(btn('Copiar resposta'));
    expect(exec).toHaveBeenCalledWith('copy');
    expect(screen.getByText('Resposta copiada.')).toBeTruthy();
  });

  it('keeps nothing in the storage and stops listening when it closes', async () => {
    const t = await mount();
    type('segredo');
    await click(btn('Enviar'));
    await t.answer({ reply: 'resposta secreta' });
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    t.unmount();
    expect(t.off).toHaveBeenCalled();
  });
});

describe('bridgeActions', () => {
  it('sends requests the IPC schema accepts, waits longer than the daemon, and hears only bridge_wait', async () => {
    const sent: RendererToMainInput[] = [];
    let deliver: (m: MainToRenderer) => void = () => {};
    const listeners: ((m: MainToRenderer) => void)[] = [];
    const api: JarbasApi = {
      send: (m) => sent.push(m),
      on: (cb) => {
        listeners.push(cb);
        return () => void listeners.splice(listeners.indexOf(cb), 1);
      },
    };
    deliver = (m) => listeners.forEach((l) => l(m));
    const timeouts: number[] = [];
    const rpc = createRpc(api, { schedule: (_fn, ms) => (timeouts.push(ms), () => {}) });
    const a = bridgeActions(rpc, api);
    void a.state();
    void a.profiles();
    void a.sessions('trabalho');
    void a.ask('trabalho', 'x'.repeat(BRIDGE_TEXT_MAX), 'nova');
    void a.waits();
    void a.cancel('w1');
    for (const m of sent) expect(RendererToMain.safeParse(m).success, JSON.stringify(m).slice(0, 60)).toBe(true);
    expect(LONG_RPC_MS).toBeGreaterThan(80_000);
    expect(timeouts.slice(0, 4)).toEqual([LONG_RPC_MS, LONG_RPC_MS, LONG_RPC_MS, LONG_RPC_MS]);

    const seen = vi.fn();
    const off = a.onWait(seen);
    deliver({ type: 'push', msg: { type: 'bridge_wait', wait: wait() } });
    deliver({ type: 'conn', state: 'open' });
    off();
    deliver({ type: 'push', msg: { type: 'bridge_wait', wait: wait() } });
    expect(seen).toHaveBeenCalledTimes(1);
  });
});
