// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_TEXT_MAX, type RemoteCard } from '@jarbas/protocol';
import { TEXT_MAX } from '../src/api';
import { App } from '../src/App';
import { takePairCode } from '../src/pair-code';
import { fakes, flush, NOW, state } from './fakes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const click = async (name: string | RegExp) => {
  fireEvent.click(screen.getByRole('button', { name }));
  await flush();
};
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

async function open(f = fakes()) {
  const r = render(<App deps={f.deps} pairCode={null} />);
  await flush();
  return { ...f, ...r };
}
const tab = (name: RegExp | string) => fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name }));
const card = (over: Partial<RemoteCard> = {}): RemoteCard => ({ id: 'a', kind: 'permission', number: 7, agent: 'claude', title: 'Rodar', body: 'echo oi', truncated: false, risk: false, canApprove: true, ...over });

describe('pairing code', () => {
  it('is read from the fragment and erased from the address bar at once', () => {
    history.replaceState(null, '', '/?x=1#p=abcDEF123_-xyz');
    expect(takePairCode()).toBe('abcDEF123_-xyz');
    expect(location.hash).toBe('');
    expect(location.href).not.toContain('abcDEF');
    expect(location.search).toBe('?x=1');
  });

  it('erases a malformed code too and ignores it', () => {
    history.replaceState(null, '', '/#p=<script>');
    expect(takePairCode()).toBeNull();
    expect(location.hash).toBe('');
  });

  it('leaves other fragments alone', () => {
    history.replaceState(null, '', '/#x');
    expect(takePairCode()).toBeNull();
    expect(location.hash).toBe('#x');
    history.replaceState(null, '', '/');
  });
});

describe('pairing and login', () => {
  it('names the phone, creates the passkey, shows the check number and waits for the PC', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = fakes();
    f.server.routes['/api/pair/start'] = { challenge: 'reg' };
    f.server.routes['/api/pair/finish'] = { check: '123456' };
    f.server.routes['/api/pair/status'] = { status: 'waiting' };
    render(<App deps={f.deps} pairCode="CODE1234" />);
    type('Nome deste celular', 'Meu celular');
    await click('Criar chave com biometria');
    expect(f.posts('/api/pair/start')[0]!.body).toEqual({ code: 'CODE1234', name: 'Meu celular' });
    expect(f.deps.webauthn.register).toHaveBeenCalledWith({ optionsJSON: { challenge: 'reg' } });
    expect(f.posts('/api/pair/finish')[0]!.body).toEqual({ response: { id: 'cred' } });
    expect(screen.getByText('123456')).toBeTruthy();

    f.server.routes['/api/pair/status'] = { status: 'approved' };
    await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
    expect(screen.getByRole('button', { name: 'Entrar com biometria' })).toBeTruthy();
  });

  it('says when the PC refused', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = fakes();
    f.server.routes['/api/pair/finish'] = { check: '000111' };
    f.server.routes['/api/pair/status'] = { status: 'refused' };
    render(<App deps={f.deps} pairCode="CODE1234" />);
    await click('Criar chave com biometria');
    await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
    expect(screen.getByRole('alert').textContent).toContain('não permitiu');
  });

  it('shows an expired code in plain words', async () => {
    const f = fakes();
    f.server.fail['/api/pair/start'] = 'expired';
    render(<App deps={f.deps} pairCode="CODE1234" />);
    await click('Criar chave com biometria');
    expect(screen.getByRole('alert').textContent).toContain('venceu');
  });

  it('logs in with the passkey', async () => {
    const f = fakes();
    f.server.fail['/api/me'] = 'login';
    f.server.routes['/api/login/start'] = { options: { challenge: 'in' } };
    await open(f);
    await click('Entrar com biometria');
    expect(f.posts('/api/login/finish')[0]!.body).toEqual({ assertion: { id: 'cred', signed: 'in' } });
    expect(screen.getByRole('navigation')).toBeTruthy();
  });

  it('tells an unpaired phone what to do', async () => {
    const f = fakes();
    f.server.fail['/api/me'] = 'not_paired';
    await open(f);
    expect(screen.getByRole('heading', { name: 'Celular não pareado' })).toBeTruthy();
  });

  it('retries while the PC does not answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = fakes();
    f.server.down = true;
    await open(f);
    expect(screen.getByRole('status').textContent).toContain('Sem contato');
    f.server.down = false;
    await act(async () => void (await vi.advanceTimersByTimeAsync(6000)));
    expect(screen.getByRole('navigation')).toBeTruthy();
  });
});

describe('cards', () => {
  it('shows the whole command as plain text, the risk and why it is PC only', async () => {
    const body = `<img src=x onerror=alert(1)>\n${'a'.repeat(3000)} FIM`;
    const { container } = await open(fakes(state({ cards: [card({ body, title: '<b>x</b>', risk: true, canApprove: false })] })));
    tab(/Pedidos, 1 esperando/);
    expect(screen.getByLabelText('Pedido completo').textContent).toBe(body);
    expect(container.querySelector('img, article b')).toBeNull();
    expect(screen.getByText('<b>x</b>')).toBeTruthy();
    expect(screen.getByText('Esse só no PC.').parentElement!.textContent).toContain('aprovar isso pelo celular está desligado');
    expect(screen.queryByRole('button', { name: 'Permitir uma vez' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Recusar' })).toBeTruthy();
  });

  it('never offers approval for a truncated card', async () => {
    await open(fakes(state({ cards: [card({ truncated: true, canApprove: true })] })));
    tab(/Pedidos/);
    expect(screen.queryByRole('button', { name: 'Permitir uma vez' })).toBeNull();
    expect(screen.getByText('Esse só no PC.')).toBeTruthy();
  });

  it('refuses in one tap, without a passkey', async () => {
    const f = await open(fakes(state({ cards: [card()] })));
    tab(/Pedidos/);
    await click('Recusar');
    expect(f.posts('/api/card/deny')[0]!.body).toEqual({ id: 'a', kind: 'permission' });
    expect(f.deps.webauthn.authenticate).not.toHaveBeenCalled();
  });

  it('approves with the assertion made for that card', async () => {
    const f = fakes(state({ cards: [card(), card({ id: 'b', kind: 'brain', number: 8 })] }));
    let n = 0;
    f.deps.webauthn.authenticate.mockImplementation(async ({ optionsJSON }) => ({ signed: optionsJSON.challenge, n: ++n }) as never);
    f.server.routes['/api/card/approve/start'] = { challenge: 'for-b' };
    await open(f);
    tab(/Pedidos/);
    fireEvent.click(within(screen.getByRole('article', { name: 'Pedido 8' })).getByRole('button', { name: 'Permitir uma vez' }));
    await flush();
    expect(f.posts('/api/card/approve/start').map((r) => r.body)).toEqual([{ id: 'b', kind: 'brain' }]);
    expect(f.posts('/api/card/approve/finish').map((r) => r.body)).toEqual([{ id: 'b', kind: 'brain', assertion: { signed: 'for-b', n: 1 } }]);
  });

  it('sends nothing when the biometrics are cancelled', async () => {
    const f = fakes(state({ cards: [card()] }));
    f.deps.webauthn.authenticate.mockRejectedValue(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    await open(f);
    tab(/Pedidos/);
    await click('Permitir uma vez');
    expect(f.posts('/api/card/approve/finish')).toEqual([]);
    expect(screen.getByRole('alert').textContent).toContain('Biometria cancelada');
  });

  it('cannot answer an expired card', async () => {
    await open(fakes(state({ cards: [card({ expiresAt: NOW - 1 })] })));
    tab(/Pedidos/);
    expect(screen.getByRole('button', { name: 'Recusar' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Permitir uma vez' })).toHaveProperty('disabled', true);
  });
});

describe('offline', () => {
  it('drops the cards, says when the last contact was, reconnects with back-off and recovers', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = await open(fakes(state({ cards: [card()] })));
    tab(/Pedidos/);
    expect(screen.getByRole('article')).toBeTruthy();
    f.server.down = true;
    act(() => f.source().emit('error'));
    await flush();
    expect(screen.queryByRole('article')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Permitir uma vez' })).toBeNull();
    expect(screen.getByRole('status').textContent).toMatch(/Sem contato.*Último contato às \d\d:\d\d/);

    const before = f.sources.length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(1100)));
    expect(f.sources.length).toBe(before + 1);
    f.server.down = false;
    await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
    act(() => f.source().emit('state', f.server.state));
    expect(screen.getByRole('article')).toBeTruthy();
  });

  it('notices a silently dead connection with the probe', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = await open(fakes(state({ cards: [card()] })));
    tab(/Pedidos/);
    f.server.down = true;
    await act(async () => void (await vi.advanceTimersByTimeAsync(21_000)));
    expect(screen.queryByRole('article')).toBeNull();
  });

  it('hides the cards while in the background and until a fresh state arrives', async () => {
    const f = await open(fakes(state({ cards: [card()] })));
    tab(/Pedidos/);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(screen.queryByRole('article')).toBeNull();
    expect(f.source().closed).toBe(true);
    visibility.mockReturnValue('visible');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(screen.queryByRole('article')).toBeNull();
    await flush();
    expect(screen.getByRole('article')).toBeTruthy();
    visibility.mockRestore();
  });

  it('shows no cards when the daemon behind the gateway is down', async () => {
    await open(fakes(state({ pc: { name: 'PC', daemon: false, at: NOW }, cards: [card()] })));
    tab(/Pedidos/);
    expect(screen.queryByRole('article')).toBeNull();
  });

  it('goes back to login when the session died', async () => {
    const f = await open();
    f.server.fail['/api/state'] = 'login';
    act(() => f.source().emit('error'));
    await flush();
    expect(screen.getByRole('button', { name: 'Entrar com biometria' })).toBeTruthy();
  });
});

describe('tabs', () => {
  it('Agora: summary, talking to Jarbas and stopping', async () => {
    const f = await open(fakes(state({ busy: true, cards: [] })));
    expect(screen.getByText('O Jarbas está trabalhando…')).toBeTruthy();
    expect(screen.getByText('1 sessão rodando · 2 tarefas abertas')).toBeTruthy();
    expect((screen.getByLabelText('Falar com o Jarbas') as HTMLTextAreaElement).maxLength).toBe(REMOTE_TEXT_MAX);
    expect(TEXT_MAX).toBe(REMOTE_TEXT_MAX);
    type('Falar com o Jarbas', '  bom dia  ');
    await click('Enviar');
    expect(f.posts('/api/say')[0]!.body).toEqual({ text: 'bom dia' });
    expect((screen.getByLabelText('Falar com o Jarbas') as HTMLTextAreaElement).value).toBe('');
    await click('Parar');
    expect(f.posts('/api/stop')).toHaveLength(1);
  });

  it('keeps the text when sending fails', async () => {
    const f = fakes();
    f.server.fail['/api/say'] = 'rate';
    await open(f);
    type('Falar com o Jarbas', 'oi');
    await click('Enviar');
    expect((screen.getByLabelText('Falar com o Jarbas') as HTMLTextAreaElement).value).toBe('oi');
    expect(screen.getByRole('alert').textContent).toContain('Muito rápido');
  });

  it('Sessões: status, a line only where allowed, stop after a confirmation', async () => {
    const f = await open();
    tab('Sessões');
    const first = within(screen.getByRole('article', { name: 'Arrumar o site' }));
    expect(first.getByText('rodando')).toBeTruthy();
    expect(within(screen.getByRole('article', { name: 'Revisar os testes' })).queryByRole('textbox')).toBeNull();
    type('Mandar uma linha para Arrumar o site', 'continue');
    await click('Mandar');
    expect(f.posts('/api/session/send')[0]!.body).toEqual({ id: 's1', text: 'continue' });
    fireEvent.click(first.getByRole('button', { name: 'Encerrar sessão' }));
    expect(f.posts('/api/session/stop')).toEqual([]);
    await click('Encerrar mesmo');
    expect(f.posts('/api/session/stop')[0]!.body).toEqual({ id: 's1' });
  });

  it('Tarefas: lists and adds', async () => {
    const f = await open();
    tab('Tarefas');
    expect(screen.getByText('Comprar café')).toBeTruthy();
    type('Nova tarefa', 'Regar as plantas');
    await click('Anotar');
    expect(f.posts('/api/task')[0]!.body).toEqual({ title: 'Regar as plantas' });
  });

  it('Conversa: plain text only', async () => {
    const { container } = await open(fakes(state({ chat: [{ id: 'm', from: 'jarbas', text: '<a href="x">clique</a> **oi**', at: NOW }] })));
    tab('Conversa');
    expect(screen.getByText('<a href="x">clique</a> **oi**')).toBeTruthy();
    expect(container.querySelector('a')).toBeNull();
  });

  it('Conversa: survives a browser whose scrollIntoView returns a Promise', async () => {
    Element.prototype.scrollIntoView = vi.fn(() => Promise.resolve()) as never;
    await open();
    tab('Conversa');
    tab('Agora');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Agora');
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  });

  it('opens on the tab of a tapped notification', async () => {
    history.replaceState(null, '', '/?tab=cards');
    await open();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Pedidos');
    history.replaceState(null, '', '/');
  });
});

describe('settings', () => {
  function push(permission: NotificationPermission = 'default') {
    let sub: unknown = null;
    const subscription = { endpoint: 'https://push.example.test/1', toJSON: () => ({ keys: { p256dh: 'p', auth: 'a' } }), unsubscribe: vi.fn(async () => true) };
    const pushManager = { getSubscription: vi.fn(async () => sub), subscribe: vi.fn(async () => (sub = subscription)) };
    const reg = { pushManager };
    const requestPermission = vi.fn(async () => 'granted' as const);
    vi.stubGlobal('Notification', { permission, requestPermission });
    vi.stubGlobal('PushManager', class {});
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(reg), getRegistration: async () => reg, addEventListener() {}, removeEventListener() {} } });
    return { requestPermission, pushManager };
  }
  afterEach(() => void Reflect.deleteProperty(navigator, 'serviceWorker'));

  it('asks permission only after a tap, then can test and leave', async () => {
    const p = push();
    const f = fakes();
    f.server.routes['/api/push/key'] = { key: 'AQID' };
    await open(f);
    await click('Ajustes');
    expect(p.requestPermission).not.toHaveBeenCalled();
    await click('Ligar notificações');
    expect(p.requestPermission).toHaveBeenCalledTimes(1);
    expect(f.posts('/api/push/subscribe')[0]!.body).toEqual({ endpoint: 'https://push.example.test/1', keys: { p256dh: 'p', auth: 'a' } });
    await click('Mandar um teste');
    expect(f.posts('/api/push/test')).toHaveLength(1);
    await click('Sair');
    expect(f.posts('/api/push/unsubscribe')).toHaveLength(1);
    expect(f.posts('/api/logout')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Entrar com biometria' })).toBeTruthy();
  });

  it('tells an iPhone to add the app to the Home Screen first', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)');
    await open();
    await click('Ajustes');
    expect(screen.getByRole('dialog').textContent).toContain('primeiro adicione o Jarbas à Tela de Início');
    expect(screen.getByRole('dialog').textContent).toContain('Compartilhar');
    expect(screen.queryByRole('button', { name: 'Ligar notificações' })).toBeNull();
    vi.restoreAllMocks();
  });

  it('offers the Android install prompt', async () => {
    const prompt = vi.fn(async () => {});
    const e = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt });
    act(() => void window.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(true);
    await open();
    await click('Ajustes');
    await click('Instalar o app');
    expect(prompt).toHaveBeenCalled();
  });
});
