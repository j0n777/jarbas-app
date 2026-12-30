// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IslandApp, LEAVE_GRACE_MS, PLAY_ARM_MS } from '../../src/renderer/pages/island/IslandApp';
import { createIslandHost } from '../../src/renderer/pages/island/host';
import type { JarbasApi, MainToRenderer, RendererToMain } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  disconnect() {}
};

let now = 0;
function setup() {
  const sent: RendererToMain[] = [];
  const subs = new Set<(m: MainToRenderer) => void>();
  const api = { send: (m: RendererToMain) => void sent.push(m), on: (cb: (m: MainToRenderer) => void) => (subs.add(cb), () => subs.delete(cb)) } as unknown as JarbasApi;
  const host = createIslandHost(api, { sync: new Set() });
  render(<IslandApp host={host} trustedOnly={false} clock={() => now} />);
  const emit = (m: unknown) => act(() => void [...subs].forEach((cb) => cb(m as MainToRenderer)));
  return { sent, emit };
}
const pill = () => document.querySelector<HTMLElement>('[data-ui="island-pill"]')!;
const hover = () => act(() => void fireEvent.mouseMove(pill(), {}));
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
const routine = { id: 'rotina-bom-dia', name: 'Bom dia', enabled: false, trigger: { kind: 'phrase', text: 'bom dia' }, actions: [{ kind: 'greet' }] };

beforeEach(() => {
  now = 1_000_000;
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('island hub', () => {
  it('opens on hover and closes only after the grace time', () => {
    const { sent } = setup();
    expect(pill().dataset['mode']).toBe('rest');
    hover();
    expect(pill().dataset['mode']).toBe('hub');
    expect(sent).toContainEqual({ type: 'island_hit', on: true });
    act(() => void fireEvent.mouseMove(document.body));
    act(() => void vi.advanceTimersByTime(LEAVE_GRACE_MS - 1));
    expect(pill().dataset['mode']).toBe('hub');
    act(() => void vi.advanceTimersByTime(1));
    expect(pill().dataset['mode']).toBe('rest');
  });

  it('a routine runs only from a real click made after the hub settled', () => {
    const { sent, emit } = setup();
    emit({ type: 'routines_state', state: { routines: [routine] } });
    hover();
    tab('Rotinas');
    const play = () => screen.getByRole('button', { name: 'Executar Bom dia agora' });
    fireEvent.click(play(), { detail: 1 });
    now += PLAY_ARM_MS;
    fireEvent.click(play(), { detail: 0 });
    fireEvent.click(play(), { detail: 2 });
    expect(sent.filter((m) => m.type === 'routines_run')).toEqual([]);
    fireEvent.click(play(), { detail: 1 });
    expect(sent.filter((m) => m.type === 'routines_run')).toEqual([{ type: 'routines_run', id: 'rotina-bom-dia' }]);
  });

  it('the words under the reactor follow the colour: amber for a waiting session', () => {
    const { emit } = setup();
    hover();
    const label = () => document.querySelector('[data-ui="island-state"]')!.textContent;
    expect([pill().dataset['tone'], label()]).toEqual(['idle', 'pronto']);
    emit({ type: 'push', msg: { type: 'session_update', session: { id: 's1', nodeId: 'n1', role: 'worker', status: 'waiting_user', kind: 'pty', preset: 'claude', projectRoot: 'C:\\p', title: 't', createdAt: 1, updatedAt: 1 } } });
    expect([pill().dataset['tone'], label()]).toEqual(['attention', 'aguardando você']);
  });

  it('shows the world as main pushed it, as text, and says when it is stale', () => {
    const { emit } = setup();
    emit({ type: 'hud_world', world: { omega: 2, stale: true, headlines: [{ title: '<b>oi</b>', at: now }] } });
    hover();
    tab('Mundo');
    expect(screen.getByText('<b>oi</b>')).toBeTruthy();
    expect(screen.getByText('sem atualização')).toBeTruthy();
    expect(document.querySelector('.ip-panel b b')).toBeNull();
  });
});
