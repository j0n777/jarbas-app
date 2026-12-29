// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWindowGeometry } from '../../src/renderer/canvas/geometry';
import { Dialogs } from '../../src/renderer/dialogs/Dialogs';
import { SHOW_PENDING_EVENT } from '../../src/renderer/dialogs/pending-cards';
import type { RequestInput, Rpc } from '../../src/renderer/rpc';
import { Store } from '../../src/renderer/state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-ji-raised');
});

const rpc: Rpc = { request: vi.fn(async (_r: RequestInput) => null), pickFolder: vi.fn(), dispose: () => {} };
const request = (id: string) => ({ id, action: 'send_to_session' as const, sessionId: 'a', summary: 'pnpm build', createdAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 });

function setup() {
  const store = new Store(() => {});
  render(<Dialogs store={store} rpc={rpc} geometry={createWindowGeometry()} />);
  act(() => store.dispatch({ type: 'conn', state: 'open' }));
  return store;
}
const push = (store: Store, msg: unknown) => act(() => store.dispatch({ type: 'push', msg } as never));

describe('a card that arrives while a dialog is open', () => {
  it('no banner without a waiting request', () => {
    const store = setup();
    act(() => store.dispatch({ type: 'ui:open_dialog', kind: 'register_project' }));
    expect(screen.queryByText(/esperando você/)).toBeNull();
  });

  it('shows "1 pedido esperando você — Ver" inside the dialog, without closing it; "Ver" lifts the island and tells it to show the card', () => {
    const store = setup();
    act(() => store.dispatch({ type: 'ui:open_dialog', kind: 'register_project' }));
    push(store, { type: 'brain_request', request: request('r1') });
    const dialog = screen.getByRole('dialog', { name: 'Registrar projeto' });
    expect(dialog.textContent).toContain('1 pedido esperando você');
    const seen = vi.fn();
    window.addEventListener(SHOW_PENDING_EVENT, seen);
    fireEvent.click(screen.getByRole('button', { name: 'Ver' }));
    window.removeEventListener(SHOW_PENDING_EVENT, seen);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(document.documentElement.hasAttribute('data-ji-raised')).toBe(true);
    // the user's dialog is still there, untouched
    expect(store.getState().dialog).toEqual({ kind: 'register_project' });
    expect(screen.getByRole('dialog', { name: 'Registrar projeto' })).toBeTruthy();
    // and back
    fireEvent.click(screen.getByRole('button', { name: 'Voltar ao diálogo' }));
    expect(document.documentElement.hasAttribute('data-ji-raised')).toBe(false);
  });

  it('counts every waiting request, and the island goes back down when none is left', () => {
    const store = setup();
    act(() => store.dispatch({ type: 'ui:open_dialog', kind: 'register_project' }));
    push(store, { type: 'brain_request', request: request('r1') });
    push(store, { type: 'brain_request', request: { ...request('r2'), id: 'r2' } });
    expect(screen.getByRole('dialog').textContent).toContain('2 pedidos esperando você');
    fireEvent.click(screen.getByRole('button', { name: 'Ver' }));
    expect(document.documentElement.hasAttribute('data-ji-raised')).toBe(true);
    push(store, { type: 'brain_request_resolved', requestId: 'r1', approved: true, by: 'user' });
    push(store, { type: 'brain_request_resolved', requestId: 'r2', approved: false, by: 'user' });
    expect(screen.queryByText(/esperando você/)).toBeNull();
    expect(document.documentElement.hasAttribute('data-ji-raised')).toBe(false);
  });
});
