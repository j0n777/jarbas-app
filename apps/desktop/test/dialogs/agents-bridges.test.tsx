// @vitest-environment jsdom
import { BRIDGE_TEXT_MAX, type BridgeWait, type GrokReplyView, type GrokSettingsPatch, type GrokStatusView, type MuseAskResult, type MuseStatusView } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BridgeActions, bridgeActions, MUSE_ASK_RPC_MS } from '../../src/renderer/bridges/actions';
import { AgentsDialog } from '../../src/renderer/dialogs/Agents';
import { createRpc, LONG_RPC_MS } from '../../src/renderer/rpc';
import { type JarbasApi, type MainToRenderer, RendererToMain, type RendererToMainInput } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => cleanup());

const KEY = 'xai-chave-de-teste-123';
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const grok = (patch: Partial<GrokStatusView> = {}): GrokStatusView => ({ configured: true, enabled: true, host: 'bot.example', hasKey: true, callback: { listening: false, hasPublicBase: false }, ...patch });
const museOn: MuseStatusView = { enabled: true, available: true, loggedIn: true };
const museWait = (patch: Partial<BridgeWait> = {}): BridgeWait => ({ id: 'm1', bridge: 'muse', origin: 'user', state: 'waiting', startedAt: Date.now(), limitMs: 120_000, ...patch });

async function mount(o: { actions?: Partial<BridgeActions>; trustedOnly?: boolean; tab: 'Grok Bot' | 'Muse' }) {
  let pushReply: (r: GrokReplyView) => void = () => {};
  let pushWait: (w: BridgeWait) => void = () => {};
  const asks: { resolve(r: MuseAskResult): void; reject(e: Error): void }[] = [];
  const waitListeners = new Set<(w: BridgeWait) => void>();
  pushWait = (w) => waitListeners.forEach((l) => l(w));
  const grokReplies = vi.fn(async (): Promise<GrokReplyView[]> => []);
  const actions = {
    state: vi.fn(async () => ({ hermes: { available: false, reason: 'sem hermes' } })),
    profiles: vi.fn(async () => []),
    sessions: vi.fn(async () => []),
    ask: vi.fn(),
    waits: vi.fn(async (): Promise<BridgeWait[]> => []),
    cancel: vi.fn(async () => {}),
    onWait: vi.fn((cb: (w: BridgeWait) => void) => {
      waitListeners.add(cb);
      return () => void waitListeners.delete(cb);
    }),
    grokStatus: vi.fn(async () => grok()),
    grokSet: vi.fn(async (p: GrokSettingsPatch) => grok(p.webhookUrl ? { hasKey: false, host: 'outro.example' } : {})),
    grokSetKey: vi.fn(async (v: string) => grok({ hasKey: v !== '' })),
    grokSend: vi.fn(async () => ({ requestId: 'r1', callback: true })),
    grokReplies,
    grokRead: vi.fn(async () => '<b>oi</b>\u202E\u0007\nfim'),
    onGrokReply: vi.fn((cb: (r: GrokReplyView) => void) => {
      pushReply = cb;
      return () => {};
    }),
    museStatus: vi.fn(async () => museOn),
    museEnable: vi.fn(async (enabled: boolean): Promise<MuseStatusView> => (enabled ? museOn : { enabled: false, available: false })),
    museAsk: vi.fn(() => new Promise<MuseAskResult>((resolve, reject) => asks.push({ resolve, reject }))),
    ...o.actions,
  } satisfies BridgeActions;
  const onClose = vi.fn();
  render(<AgentsDialog actions={actions} onClose={onClose} trustedOnly={o.trustedOnly ?? false} />);
  await flush();
  fireEvent.click(screen.getByRole('tab', { name: o.tab }));
  await flush();
  const settle = async (fn: () => void) => {
    await act(async () => fn());
    await flush();
  };
  return {
    actions,
    grokReplies,
    onClose,
    pushReply: (r: GrokReplyView) => settle(() => pushReply(r)),
    pushWait: (w: BridgeWait) => settle(() => pushWait(w)),
    answer: (r: MuseAskResult) => settle(() => asks.shift()!.resolve(r)),
    refuse: (m: string) => settle(() => asks.shift()!.reject(new Error(m))),
  };
}

const btn = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const click = async (el: HTMLElement, detail = 1) => {
  fireEvent.click(el, { detail });
  await flush();
};
const panel = () => screen.getByRole('tabpanel');

describe('Outros agentes: the tabs', () => {
  it('starts on Hermes, moves with the arrows and mounts a section only when shown', async () => {
    const t = await mount({ tab: 'Grok Bot' });
    expect(screen.getAllByRole('tab').map((x) => x.textContent)).toEqual(['Hermes', 'Grok Bot', 'Muse']);
    expect(t.actions.museStatus).not.toHaveBeenCalled();
    const selected = () => screen.getByRole('tab', { selected: true });
    expect(selected().textContent).toBe('Grok Bot');
    fireEvent.keyDown(selected(), { key: 'ArrowRight' });
    await flush();
    expect(selected().textContent).toBe('Muse');
    expect(document.activeElement).toBe(selected());
    expect(selected().tabIndex).toBe(0);
    fireEvent.keyDown(selected(), { key: 'ArrowRight' });
    expect(selected().textContent).toBe('Hermes');
    fireEvent.keyDown(selected(), { key: 'End' });
    expect(selected().textContent).toBe('Muse');
    expect(panel().textContent).toContain('experimental, não oficial');
  });
});

describe('Outros agentes: Grok Bot', () => {
  it('shows only the host, and warns that a new address drops the key before saving it', async () => {
    const t = await mount({ tab: 'Grok Bot' });
    expect(screen.getByText('Cadastrado no servidor bot.example.')).toBeTruthy();
    expect(field('Endereço da rotina').value).toBe('');
    const warning = screen.getByText('Trocar o endereço apaga a chave cadastrada.');
    expect(warning.className).not.toContain('is-warn');
    type('Endereço da rotina', 'https://outro.example/segredo');
    expect(warning.className).toContain('is-warn');
    await click(btn('Salvar endereço'));
    expect(t.actions.grokSet).toHaveBeenCalledWith({ webhookUrl: 'https://outro.example/segredo' });
    expect(field('Endereço da rotina').value).toBe('');
    expect(document.body.innerHTML).not.toContain('segredo');
    expect(screen.getByText('Nenhuma chave cadastrada.')).toBeTruthy();
    expect(screen.getByText('Falta a chave da rotina: salve-a em Configuração.')).toBeTruthy();
    expect(screen.queryByLabelText('Mensagem')).toBeNull();
  });

  it('saves the key, leaves no trace of it in the page, and removes it', async () => {
    const t = await mount({ tab: 'Grok Bot', actions: { grokStatus: vi.fn(async () => grok({ hasKey: false })) } });
    const input = field('Chave da rotina');
    expect(input.type).toBe('password');
    type('Chave da rotina', KEY);
    expect(input.getAttribute('value')).toBeNull();
    await click(btn('Salvar chave'));
    expect(t.actions.grokSetKey).toHaveBeenCalledWith(KEY);
    expect(input.value).toBe('');
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(screen.getAllByText('Chave cadastrada.').length).toBeGreaterThan(0);
    await click(btn('Remover chave'));
    // the first click only asks; a double-click's second click does not confirm
    expect(t.actions.grokSetKey).toHaveBeenCalledTimes(1);
    expect(btn('Confirmar: apagar').className).toContain('danger');
    await click(btn('Confirmar: apagar'), 2);
    expect(t.actions.grokSetKey).toHaveBeenCalledTimes(1);
    await click(btn('Confirmar: apagar'));
    expect(t.actions.grokSetKey).toHaveBeenLastCalledWith('');
    expect(screen.getByText('Chave removida.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remover chave' })).toBeNull();
  });

  it('refuses a key with spaces without sending it, and keeps a refused one in the field', async () => {
    const t = await mount({ tab: 'Grok Bot', actions: { grokSetKey: vi.fn(async () => Promise.reject(new Error('chave curta demais: use pelo menos 8 caracteres'))) } });
    type('Chave da rotina', 'duas palavras');
    await click(btn('Salvar chave'));
    expect(t.actions.grokSetKey).not.toHaveBeenCalled();
    type('Chave da rotina', 'curta');
    await click(btn('Salvar chave'));
    expect(screen.getByRole('alert').textContent).toBe('chave curta demais: use pelo menos 8 caracteres');
    expect(field('Chave da rotina').value).toBe('curta');
  });

  it('switches the bridge, and saves or removes the return path', async () => {
    const t = await mount({ tab: 'Grok Bot', actions: { grokStatus: vi.fn(async () => grok({ enabled: false, callback: { listening: false, port: 8765, hasPublicBase: true } })) } });
    await click(screen.getByRole('switch', { name: 'Ponte com o Grok Bot ligada' }));
    expect(t.actions.grokSet).toHaveBeenLastCalledWith({ enabled: true });
    expect(screen.getByText('Avançado: retorno da resposta (opcional)').closest('details')!.open).toBe(false);
    type('Porta neste computador', '80');
    type('Endereço https público', 'https://tunel.example');
    await click(btn('Salvar retorno'));
    expect(screen.getByRole('alert').textContent).toContain('Porta inválida');
    type('Porta neste computador', '8765');
    await click(btn('Salvar retorno'));
    expect(t.actions.grokSet).toHaveBeenLastCalledWith({ callbackPort: 8765, callbackBase: 'https://tunel.example' });
  });

  it('once configured the message leads and the setup is collapsed; unready it names only the missing step', async () => {
    await mount({ tab: 'Grok Bot' });
    const setup = () => screen.getByText('Configuração').closest('details')!;
    expect(setup().open).toBe(false);
    expect(field('Mensagem')).toBeTruthy();
    cleanup();
    await mount({ tab: 'Grok Bot', actions: { grokStatus: vi.fn(async () => grok({ enabled: false })) } });
    expect(setup().open).toBe(true);
    expect(screen.getByText('Falta ligar a ponte em Configuração.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Enviar' })).toBeNull();
  });

  it('an unavailable bridge says what is wrong, what to do, and checks again', async () => {
    const grokStatus = vi.fn().mockRejectedValueOnce(new Error('a ponte com o Grok Bot está indisponível')).mockResolvedValue(grok());
    await mount({ tab: 'Grok Bot', actions: { grokStatus } });
    expect(screen.getByRole('alert').textContent).toBe('A ponte com o Grok Bot está indisponível.');
    expect(within(panel()).getByText(/feche e abra o Jarbas/)).toBeTruthy();
    await click(btn('Verificar de novo'));
    expect(field('Mensagem')).toBeTruthy();
  });

  it('a synthetic click sends nothing', async () => {
    const t = await mount({ tab: 'Grok Bot', trustedOnly: true });
    type('Mensagem', 'oi');
    await click(btn('Enviar'));
    expect(t.actions.grokSend).not.toHaveBeenCalled();
  });

  it('sends once, says the run only started, and shows a reply as plain text', async () => {
    const t = await mount({ tab: 'Grok Bot' });
    type('Mensagem', 'a'.repeat(BRIDGE_TEXT_MAX + 1));
    expect(btn('Enviar').disabled).toBe(true);
    type('Mensagem', 'linha 1\nlinha 2');
    t.grokReplies.mockResolvedValue([{ requestId: 'r1', sentAt: 1, status: 'waiting' }]);
    await click(btn('Enviar'));
    expect(t.actions.grokSend).toHaveBeenCalledWith('linha 1\nlinha 2');
    expect(field('Mensagem').value).toBe('');
    expect(screen.getByText(/a execução começou, o que não quer dizer que terminou/)).toBeTruthy();
    const list = () => screen.getByRole('list', { name: 'Respostas' });
    expect(list().textContent).toContain('sem resposta ainda');
    expect(within(list()).queryByRole('button')).toBeNull();
    await t.pushReply({ requestId: 'r1', sentAt: 1, status: 'answered', chars: 12 });
    expect(within(list()).getAllByRole('listitem')).toHaveLength(1);
    expect(list().textContent).toContain('respondida (12 caracteres)');
    await click(btn('Ver resposta'));
    expect(t.actions.grokRead).toHaveBeenCalledWith('r1');
    expect(field('Resposta do Grok Bot (texto de fora)').value).toBe('<b>oi</b>\nfim');
    expect(panel().querySelector('b')).toBeNull();
  });

  it('keeps the text after a failed send and holds the dialog while sending', async () => {
    let reject: (e: Error) => void = () => {};
    const t = await mount({ tab: 'Grok Bot', actions: { grokSend: vi.fn(() => new Promise<never>((_r, j) => (reject = j))) } });
    type('Mensagem', 'oi');
    await click(btn('Enviar'));
    expect(btn('Fechar').disabled).toBe(true);
    expect((screen.getByRole('tab', { name: 'Hermes' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(t.onClose).not.toHaveBeenCalled();
    await act(async () => reject(new Error('o Grok Bot recusou a chave da rotina')));
    await flush();
    expect(screen.getByRole('alert').textContent).toBe('o Grok Bot recusou a chave da rotina');
    expect(field('Mensagem').value).toBe('oi');
    expect(btn('Fechar').disabled).toBe(false);
  });
});

describe('Outros agentes: Muse', () => {
  it('shows the notice, stays off until switched on, and says why it cannot send', async () => {
    const t = await mount({ tab: 'Muse', actions: { museStatus: vi.fn(async () => ({ enabled: false, available: false, reason: 'a ponte com o Muse está desligada' })), museEnable: vi.fn(async () => ({ enabled: true, available: true, loggedIn: false, reason: 'não conectado: rode o login' })) } });
    expect(panel().textContent).toContain('Ponte experimental, não oficial');
    expect(screen.queryByLabelText('Pergunta')).toBeNull();
    await click(screen.getByRole('switch', { name: 'Ponte com o Muse ligada' }));
    expect(t.actions.museEnable).toHaveBeenCalledWith(true);
    expect(screen.getByText('O Muse não está pronto')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('Não conectado: rode o login.');
    expect(btn('Verificar de novo')).toBeTruthy();
    expect(screen.queryByLabelText('Pergunta')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Enviar' })).toBeNull();
  });

  it('a synthetic click sends nothing', async () => {
    const t = await mount({ tab: 'Muse', trustedOnly: true });
    type('Pergunta', 'oi');
    await click(btn('Enviar'));
    expect(t.actions.museAsk).not.toHaveBeenCalled();
  });

  it('by default asks for no conversation option: a muse-assistant without them still works', async () => {
    const t = await mount({ tab: 'Muse' });
    expect((field('Conversa') as unknown as HTMLSelectElement).value).toBe('atual');
    type('Pergunta', 'oi');
    await click(btn('Enviar'));
    expect(t.actions.museAsk).toHaveBeenLastCalledWith('oi', {});
  });

  it('starts a new conversation, then continues the returned one; the reply is plain text', async () => {
    const t = await mount({ tab: 'Muse' });
    const conversation = () => field('Conversa') as unknown as HTMLSelectElement;
    expect(conversation().options[2]!.disabled).toBe(true);
    fireEvent.change(conversation(), { target: { value: 'nova' } });
    type('Pergunta', 'ideias?');
    await click(btn('Enviar'));
    expect(t.actions.museAsk).toHaveBeenLastCalledWith('ideias?', { newThread: true });
    expect(btn('Fechar').disabled).toBe(true);
    await t.answer({ reply: '<img src=x onerror=alert(1)>\u202Efim', thread: 't-1' });
    expect(field('Resposta do Muse (texto de fora)').value).toBe('<img src=x onerror=alert(1)>fim');
    expect(panel().querySelector('img')).toBeNull();
    expect(conversation().value).toBe('anterior');
    type('Pergunta', 'mais uma');
    await click(btn('Enviar'));
    expect(t.actions.museAsk).toHaveBeenLastCalledWith('mais uma', { thread: 't-1' });
    await t.answer({ reply: 'ok' });
    expect(conversation().value).toBe('atual');
  });

  it('cancels the wait and keeps the text', async () => {
    const t = await mount({ tab: 'Muse' });
    type('Pergunta', 'demorado');
    await click(btn('Enviar'));
    await t.pushWait(museWait());
    expect(screen.getByText('Pergunta enviada ao Muse; a resposta ainda não chegou.')).toBeTruthy();
    await click(btn('Cancelar'));
    expect(t.actions.cancel).toHaveBeenCalledWith('m1');
    await t.refuse('o pedido ao Muse foi cancelado');
    expect(screen.getByText('Pergunta cancelada; o Muse pode já ter recebido o texto.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(field('Pergunta').value).toBe('demorado');
  });
});

describe('bridgeActions: Grok Bot and Muse', () => {
  it('sends requests the IPC schema accepts, with the waits they need, and hears grok_reply', () => {
    const sent: RendererToMainInput[] = [];
    const listeners: ((m: MainToRenderer) => void)[] = [];
    const api: JarbasApi = { send: (m) => sent.push(m), on: (cb) => (listeners.push(cb), () => {}) };
    const timeouts: number[] = [];
    const a = bridgeActions(createRpc(api, { schedule: (_fn, ms) => (timeouts.push(ms), () => {}) }), api);
    void a.grokStatus();
    void a.grokSet({ enabled: true, webhookUrl: 'https://bot.example/h' });
    void a.grokSetKey(KEY);
    void a.grokReplies();
    void a.grokRead('r1');
    void a.grokSend('oi');
    void a.museStatus();
    void a.museEnable(true);
    void a.museAsk('oi', { newThread: true });
    for (const m of sent) expect(RendererToMain.safeParse(m).success, JSON.stringify(m).slice(0, 80)).toBe(true);
    expect(timeouts.slice(5)).toEqual([LONG_RPC_MS, LONG_RPC_MS, LONG_RPC_MS, MUSE_ASK_RPC_MS]);
    expect(MUSE_ASK_RPC_MS).toBe(140_000);
    const seen = vi.fn();
    a.onGrokReply(seen);
    const reply: GrokReplyView = { requestId: 'r1', sentAt: 1, status: 'answered', chars: 2 };
    listeners.at(-1)!({ type: 'push', msg: { type: 'grok_reply', reply } });
    expect(seen).toHaveBeenCalledWith(reply);
  });
});
