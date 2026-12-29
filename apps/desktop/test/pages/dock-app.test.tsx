// @vitest-environment jsdom
import { DEFAULT_VOICE_SETTINGS } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RENDERER_TYPES_FOR } from '../../src/main/windows/routing';
import { createPageHost } from '../../src/renderer/pages/page-host';
import { DockApp } from '../../src/renderer/pages/dock/DockApp';
import type { MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);
beforeAll(() => {
  // jsdom has no ResizeObserver: the dock only needs observe/disconnect
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    disconnect() {}
  };
});

const session = (id: string, status: 'running' | 'waiting_user') => ({ id, nodeId: 'n', role: 'worker' as const, status, createdAt: 1, updatedAt: 1, kind: 'pty' as const, preset: 'shell', projectRoot: 'C:\\p', title: `sessão ${id}` });

function fakeApi() {
  const sent: RendererToMainInput[] = [];
  const listeners = new Set<(m: MainToRenderer) => void>();
  const api = {
    send: (m: RendererToMainInput) => void sent.push(m),
    on: (cb: (m: MainToRenderer) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  const emit = (m: MainToRenderer) => act(() => {
    for (const cb of [...listeners]) cb(m);
  });
  return { api, sent, emit };
}

describe('DockApp (only the dock kind\'s messages ever leave the page)', () => {
  it('every control, on a populated dock, sends only types RENDERER_TYPES_FOR.dock allows — never output:sync', () => {
    const { api, sent, emit } = fakeApi();
    const host = createPageHost(api);
    render(<DockApp host={host} />);
    emit({ type: 'conn', state: 'open' });
    emit({ type: 'voice_state', state: { phase: 'sleeping', mic: 'watching', enabled: true, muted: false, engines: { whisper: 'ready', piper: 'ready', wake: 'ready' }, settings: DEFAULT_VOICE_SETTINGS, items: [], devices: { inputs: [], outputs: [] } } } as MainToRenderer);
    const idOf = (t: string) => sent.flatMap((m) => (m.type === 'request' && m.req.type === t ? [m.id] : []))[0] ?? '';
    emit({ type: 'response', id: idOf('list_sessions'), ok: true, result: [session('a', 'running'), session('b', 'waiting_user')] });
    emit({ type: 'response', id: idOf('get_autonomy'), ok: true, result: { global: 'perguntar', projects: {} } }); // off the default: the chip shows
    emit({ type: 'push', msg: { type: 'paired_client', at: 1 } } as MainToRenderer);
    expect(screen.getByRole('button', { name: /Autonomia: Perguntar/ })).toBeTruthy();
    for (const b of [...document.querySelectorAll('button')]) if (b.isConnected) fireEvent.click(b, { detail: 1 });
    // and every item of the Menu (each choice closes it: open it again for the next)
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }), { detail: 1 });
    const labels = screen.getAllByRole('menuitem').map((m) => m.textContent ?? '');
    expect(labels).toContain('Canvas');
    for (const label of labels) {
      if (!screen.queryByRole('menu')) fireEvent.click(screen.getByRole('button', { name: 'Menu' }), { detail: 1 });
      fireEvent.click(screen.getByRole('menuitem', { name: label }), { detail: 1 });
    }
    emit({ type: 'conn', state: 'error', detail: 'o Jarbas parou' });
    fireEvent.click(screen.getByRole('button', { name: 'Tentar novamente' }));
    const types = sent.map((m) => m.type);
    for (const t of types) expect(RENDERER_TYPES_FOR.dock.has(t), t).toBe(true);
    expect(types).not.toContain('output:sync');
    // what the controls did, in kind
    expect(types).toEqual(expect.arrayContaining(['dock_resize', 'dialog_open', 'session_focus', 'mode_set', 'voice_set', 'daemon:retry']));
    expect(sent).toContainEqual({ type: 'session_focus', sessionId: 'b' });
    expect(sent).toContainEqual({ type: 'mode_set', mode: 'canvas' });
    expect(sent).toContainEqual({ type: 'daemon:retry' });
  });
});
