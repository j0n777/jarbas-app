// @vitest-environment jsdom
import type { BridgeWait } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BridgeWaitStatus, bridgeCancel, waitLabel } from '../../src/renderer/bridge-wait/BridgeWaitStatus';
import { Island } from '../../src/renderer/island/Island';
import { DockBar } from '../../src/renderer/pages/dock/DockBar';
import { dockContentSize } from '../../src/renderer/pages/dock/resize';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const wait = (over: Partial<BridgeWait> = {}): BridgeWait => ({ id: 'w1', bridge: 'hermes', target: 'pesquisa', origin: 'brain', state: 'waiting', startedAt: 1000, limitMs: 80_000, ...over });
const state: UiState = { ...initialState, conn: 'open', bridgeWaits: [wait()] };

describe('BridgeWaitStatus', () => {
  it('says who is awaited and counts the seconds, which the status region never holds', () => {
    vi.useFakeTimers();
    vi.setSystemTime(24_000);
    const r = render(<BridgeWaitStatus waits={[wait()]} />);
    expect(screen.getByText('23 s')).toBeTruthy();
    act(() => void vi.advanceTimersByTime(2000));
    expect(screen.getByText('25 s')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Esperando o Hermes (perfil pesquisa)…');
    r.rerender(<BridgeWaitStatus waits={[]} />);
    expect(screen.getByRole('status').textContent).toBe('');
    expect(r.container.querySelector('.bw')).toBeNull();
  });

  it('names each bridge, with and without a profile, and sanitizes it', () => {
    expect(waitLabel({ bridge: 'grok' })).toBe('Esperando o Grok Bot…');
    expect(waitLabel({ bridge: 'muse', target: 'a\u202eb' })).not.toContain('\u202e');
  });

  it('read-only without onCancel', () => {
    render(<BridgeWaitStatus waits={[wait()]} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('cancels the wait that was clicked, once; a refusal gives the button back', async () => {
    const onCancel = vi.fn(() => Promise.reject(new Error('x')));
    render(<BridgeWaitStatus waits={[wait(), wait({ id: 'w2', bridge: 'muse' })]} onCancel={onCancel} />);
    const b = screen.getByRole('button', { name: 'Cancelar a espera do Muse' }) as HTMLButtonElement;
    fireEvent.click(b);
    expect(b.disabled).toBe(true);
    await act(async () => {});
    expect(onCancel).toHaveBeenCalledExactlyOnceWith('w2');
    expect(b.disabled).toBe(false);
    expect(screen.getByRole('alert').textContent).toBe('Não consegui cancelar.');
  });

  it('bridgeCancel sends bridge_cancel with the id', async () => {
    const request = vi.fn(() => Promise.resolve(null));
    await bridgeCancel({ request } as never)('w9');
    expect(request).toHaveBeenCalledWith({ type: 'bridge_cancel', id: 'w9' });
  });
});

describe('where it shows', () => {
  const noop = () => {};
  const resolved = () => Promise.resolve(null);

  it('the island shows it closed, with the cancel button', () => {
    const cancel = vi.fn(resolved);
    render(<Island state={state} minimized={[]} onFocusSession={noop} confirm={resolved} resolveProposal={resolved} openDialog={noop} cancelWait={cancel} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar a espera do Hermes' }));
    expect(cancel).toHaveBeenCalledWith('w1');
  });

  it('the system mode dock shows it and counts it in the window height', () => {
    const cancel = vi.fn(resolved);
    render(<DockBar state={state} conn={{ state: 'open' }} confirm={resolved} resolveProposal={resolved} openDialog={noop} focusSession={noop} dismissPairedAlert={noop} onCanvasMode={noop} onRetry={noop} cancelWait={cancel} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar a espera do Hermes' }));
    expect(cancel).toHaveBeenCalledWith('w1');
    const bar = { offsetWidth: 500, scrollWidth: 500 };
    expect(dockContentSize({ bar, menu: null, cards: null, wait: { offsetHeight: 30 } }).height).toBe(dockContentSize({ bar, menu: null, cards: null }).height + 30);
  });
});
