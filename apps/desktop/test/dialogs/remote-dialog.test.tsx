// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PUBLIC_NAME_WARNING, RISK_WARNING, RemoteDialog } from '../../src/renderer/dialogs/Remote';
import { createRemotePrefs } from '../../src/renderer/remote/prefs';
import { type MainToRenderer, MainToRenderer as M2R, RendererToMain, type RendererToMainInput } from '../../src/shared/ipc';
import type { RemoteView } from '../../src/shared/remote-ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const off: RemoteView = { status: 'off', tailscale: { state: 'ready', name: 'pc.t.ts.net', https: true }, command: 'tailscale serve --bg --https=443 http://127.0.0.1:47615', daemon: true, risk: false, devices: [] };
const on: RemoteView = { ...off, status: 'on', url: 'https://pc.t.ts.net', devices: [{ id: 'd1', name: 'Celular', createdAt: 1, lastUsedAt: 2, push: false }] };

function open(trustedOnly = false) {
  const sent: RendererToMainInput[] = [];
  const listeners = new Set<(m: MainToRenderer) => void>();
  const prefs = createRemotePrefs({
    send: (m: RendererToMainInput) => void sent.push(m),
    on: (cb: (m: MainToRenderer) => void) => (listeners.add(cb), () => listeners.delete(cb)),
  } as never);
  const view = render(<RemoteDialog prefs={prefs} onClose={() => {}} trustedOnly={trustedOnly} now={() => 0} />);
  const emit = (state: RemoteView) =>
    act(() => {
      for (const cb of [...listeners]) cb(M2R.parse({ type: 'remote_state', state }));
    });
  const click = (name: string | RegExp, detail = 1) => fireEvent.click(screen.getByRole('button', { name }), { detail });
  /** What the clicks sent (without the dialog's own "give me the state"). */
  const acts = () => sent.filter((m) => m.type !== 'remote_get' && m.type !== 'remote_pair_cancel');
  return { sent, acts, emit, click, view };
}

describe('the "Celular" dialog', () => {
  it('shows the Tailscale state, the exact command and the warning before "Ligar"', () => {
    const d = open();
    expect(d.sent).toEqual([{ type: 'remote_get' }]);
    d.emit({ ...off, tailscale: { state: 'logged_out', https: false } });
    expect(screen.getByRole('button', { name: 'Ligar' })).toHaveProperty('disabled', true);
    d.emit(off);
    expect(screen.getByText(off.command)).toBeTruthy();
    expect(screen.getByText(PUBLIC_NAME_WARNING)).toBeTruthy();
    d.click('Ligar');
    expect(d.acts()).toEqual([{ type: 'remote_enable' }]);
  });

  it('shows the QR with its countdown, then the number with "Permitir" and "Recusar"', () => {
    const d = open();
    d.emit({ ...on, pairing: { step: 'qr', qr: 'data:image/png;base64,AA', expiresAt: 90_000 } });
    expect(screen.getByRole('img', { name: /QR/ }).getAttribute('src')).toBe('data:image/png;base64,AA');
    expect(screen.getByText('expira em 1:30')).toBeTruthy();
    d.emit({ ...on, pairing: { step: 'confirm', name: 'iPhone', check: '123456', expiresAt: 90_000 } });
    expect(screen.getByText('123456')).toBeTruthy();
    d.click('Permitir');
    d.click('Recusar');
    expect(d.acts()).toEqual([
      { type: 'remote_pair_decide', allow: true, check: '123456' },
      { type: 'remote_pair_decide', allow: false, check: '123456' },
    ]);
  });

  it('pairs, removes, switches the risk (off, with a warning) and turns off; closing cancels the pairing', () => {
    const d = open();
    d.emit(on);
    const risk = screen.getByRole('checkbox', { name: 'Aprovar pedidos destrutivos pelo celular' }) as HTMLInputElement;
    expect(risk.checked).toBe(false);
    expect(screen.getByText(RISK_WARNING)).toBeTruthy();
    fireEvent.click(risk, { detail: 1 });
    // never optimistic: only main's state checks it
    expect(risk.checked).toBe(false);
    d.click('Parear um celular');
    d.click('Remover Celular');
    d.click('Desligar acesso remoto');
    expect(d.acts()).toEqual([{ type: 'remote_risk_set', on: true }, { type: 'remote_pair_start' }, { type: 'remote_device_remove', id: 'd1' }, { type: 'remote_disable' }]);
    for (const m of d.sent) expect(RendererToMain.safeParse(m).success).toBe(true);
    d.view.unmount();
    expect(d.sent.at(-1)).toEqual({ type: 'remote_pair_cancel' });
  });

  it('a script cannot press anything, nor the second click of a double click', () => {
    const d = open(true);
    d.emit(off);
    d.click('Ligar');
    d.emit(on);
    d.click('Parear um celular');
    d.click('Desligar acesso remoto');
    d.click('Remover Celular');
    fireEvent.click(screen.getByRole('checkbox'), { detail: 1 });
    d.emit({ ...on, pairing: { step: 'confirm', name: 'x', check: '000001', expiresAt: 1 } });
    d.click('Permitir');
    expect(d.acts()).toEqual([]);
    cleanup();
    const e = open();
    e.emit(off);
    e.click('Ligar', 2);
    expect(e.acts()).toEqual([]);
  });
});
