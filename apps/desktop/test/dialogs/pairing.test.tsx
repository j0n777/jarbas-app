// @vitest-environment jsdom
import { PAIR_DISABLED, PAIR_LOCKED } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PairingDialog, type PairingDialogProps } from '../../src/renderer/dialogs/Pairing';
import type { RequestInput, Rpc } from '../../src/renderer/rpc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = 5_000_000;
const flush = () => act(async () => {});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setup(over: Partial<PairingDialogProps> = {}, answer: (req: RequestInput) => unknown = () => ({ paired: true })) {
  const calls: RequestInput[] = [];
  const rpc: Rpc = {
    request: vi.fn(async (req: RequestInput) => {
      calls.push(req);
      return answer(req);
    }),
    pickFolder: vi.fn(async () => undefined),
    dispose: () => {},
  };
  const props: PairingDialogProps = {
    pairing: { state: 'waiting', expiresAt: T0 + 120_000 },
    rpc,
    startPairing: vi.fn(),
    now: () => T0,
    ...over,
  };
  const r = render(<PairingDialog {...props} />);
  const input = () => screen.getByLabelText('Código de pareamento') as HTMLInputElement;
  const pair = () => screen.getByRole('button', { name: 'Parear' }) as HTMLButtonElement;
  const regen = () => screen.getByRole('button', { name: /Gerar novo código/ }) as HTMLButtonElement;
  return { ...r, rpc, calls, props, input, pair, regen };
}

describe('Pareamento', () => {
  it('is a modal dialog', () => {
    setup();
    const d = screen.getByRole('dialog', { name: /Parear/ });
    expect(d.getAttribute('aria-modal')).toBe('true');
  });

  it('needed: asks for a code once by itself and explains', async () => {
    const t = setup({ pairing: { state: 'needed' } });
    await flush();
    expect(t.props.startPairing).toHaveBeenCalledTimes(1);
    t.rerender(<PairingDialog {...t.props} pairing={{ state: 'needed' }} />);
    expect(t.props.startPairing).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/O Jarbas já está rodando/)).toBeTruthy();
  });

  it('needed with a daemon reason (e.g. rate limit): shows it and does not ask again by itself', async () => {
    const t = setup({ pairing: { state: 'needed', detail: 'muitos pedidos de pareamento; tente mais tarde' } });
    await flush();
    expect(t.props.startPairing).not.toHaveBeenCalled();
    expect(screen.getByText(/muitos pedidos de pareamento/)).toBeTruthy();
    fireEvent.click(t.regen());
    expect(t.props.startPairing).toHaveBeenCalledTimes(1);
  });

  it('waiting: tells where the code is, including the Focus Assist hint', () => {
    setup();
    expect(screen.getByText('Digite o código de 6 números que apareceu na notificação.')).toBeTruthy();
    const hint = screen.getByText('Se a notificação não aparecer, verifique as notificações do Windows (Assistente de Foco).');
    expect(hint.closest('details')?.querySelector('summary')?.textContent).toBe('Não apareceu?');
  });

  it('accepts digits only', () => {
    const t = setup();
    fireEvent.change(t.input(), { target: { value: '12a3 4-5' } });
    expect(t.input().value).toBe('12345');
    fireEvent.change(t.input(), { target: { value: '123 456 789' } });
    expect(t.input().value).toBe('123456');
  });

  it('never submits by itself on 6 digits: only the button or Enter', async () => {
    const t = setup();
    fireEvent.change(t.input(), { target: { value: '123456' } });
    await flush();
    expect(t.calls).toHaveLength(0);
    fireEvent.click(t.pair());
    await flush();
    expect(t.calls).toEqual([{ type: 'pair_confirm', code: '123456' }]);
  });

  it('Enter submits only with exactly 6 digits and a code not expired', async () => {
    let now = T0;
    const t = setup({ now: () => now });
    fireEvent.change(t.input(), { target: { value: '12345' } });
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    await flush();
    expect(t.calls).toHaveLength(0);
    fireEvent.change(t.input(), { target: { value: '123456' } });
    now = T0 + 121_000;
    t.rerender(<PairingDialog {...t.props} now={() => now} />);
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    await flush();
    expect(t.calls).toHaveLength(0);
    now = T0;
    t.rerender(<PairingDialog {...t.props} now={() => now} />);
    fireEvent.keyDown(t.input(), { key: 'Enter' });
    await flush();
    expect(t.calls).toEqual([{ type: 'pair_confirm', code: '123456' }]);
  });

  it('tab order: field, Parear, Gerar novo código', () => {
    setup();
    const order = [...screen.getByRole('dialog').querySelectorAll('input, button')].map((e) => (e.tagName === 'INPUT' ? 'input' : e.textContent));
    expect(order).toEqual(['input', 'Parear', 'Gerar novo código']);
  });

  it('a transport failure says so (not the wrong-code message)', async () => {
    for (const err of ['sem conexão com o Jarbas', 'sem resposta do Jarbas (tempo esgotado)']) {
      cleanup();
      const t = setup({}, () => {
        throw new Error(err);
      });
      fireEvent.change(t.input(), { target: { value: '123456' } });
      fireEvent.click(t.pair());
      await flush();
      expect(screen.getByRole('alert').textContent).toMatch(/não foi possível falar com o Jarbas/i);
      expect(t.input().value).toBe('123456');
    }
  });

  it('Parear is disabled until 6 digits', () => {
    const t = setup();
    expect(t.pair().disabled).toBe(true);
    fireEvent.change(t.input(), { target: { value: '12345' } });
    expect(t.pair().disabled).toBe(true);
    fireEvent.change(t.input(), { target: { value: '123456' } });
    expect(t.pair().disabled).toBe(false);
  });

  it.each(['código inválido ou expirado', 'qualquer outra coisa', PAIR_LOCKED])('a refusal shows one uniform message (%s) and clears the input', async (err) => {
    const t = setup({}, () => {
      throw new Error(err);
    });
    fireEvent.change(t.input(), { target: { value: '000000' } });
    fireEvent.click(t.pair());
    await flush();
    expect(screen.getByRole('alert').textContent).toBe('Código inválido ou expirado. Confira a notificação ou gere um novo código.');
    expect(t.input().value).toBe('');
  });

  it('in flight: buttons disabled', async () => {
    let release!: () => void;
    const t = setup({}, () => new Promise((r) => (release = () => r({ paired: true }))));
    fireEvent.change(t.input(), { target: { value: '123456' } });
    fireEvent.click(t.pair());
    await flush();
    expect(t.pair().disabled).toBe(true);
    expect(t.regen().disabled).toBe(true);
    await act(async () => release());
  });

  it('shows the countdown and, once expired, asks for a new code', () => {
    let now = T0;
    const t = setup({ pairing: { state: 'waiting', expiresAt: T0 + 65_000 }, now: () => now });
    expect(screen.getByText(/expira em 1:05/)).toBeTruthy();
    now = T0 + 66_000;
    t.rerender(<PairingDialog {...t.props} pairing={{ state: 'waiting', expiresAt: T0 + 65_000 }} />);
    expect(screen.getByText(/O código expirou/)).toBeTruthy();
    fireEvent.change(t.input(), { target: { value: '123456' } });
    expect(t.pair().disabled).toBe(true);
  });

  it('the countdown ticks by itself', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    setup({ pairing: { state: 'waiting', expiresAt: T0 + 10_000 }, now: undefined });
    expect(screen.getByText(/expira em 0:10/)).toBeTruthy();
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByText(/expira em 0:07/)).toBeTruthy();
  });

  it('gerar novo código asks main for a new one', () => {
    const t = setup();
    fireEvent.click(t.regen());
    expect(t.props.startPairing).toHaveBeenCalledTimes(1);
  });

  it('locked: explains the lockout, keeps a retry', () => {
    const t = setup({ pairing: { state: 'locked', detail: PAIR_LOCKED } });
    expect(screen.getByText(/Muitas tentativas erradas/)).toBeTruthy();
    expect(screen.getByText(/alguns minutos/)).toBeTruthy();
    expect(screen.queryByLabelText('Código de pareamento')).toBeNull();
    expect(t.regen().disabled).toBe(false);
  });

  it('disabled until restart: explains and offers no retry', () => {
    const t = setup({ pairing: { state: 'locked', detail: PAIR_DISABLED } });
    expect(screen.getByText(/até o Jarbas reiniciar/)).toBeTruthy();
    expect(t.regen().disabled).toBe(true);
  });

  it('Esc does not dismiss pairing (there is nothing behind it to use)', () => {
    const t = setup();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(t.calls).toHaveLength(0);
  });

  it('done: renders nothing', () => {
    setup({ pairing: { state: 'done' } });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
