// @vitest-environment jsdom
import { DEFAULT_VOICE_SETTINGS, type VoiceState } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Island, type IslandProps } from '../../src/renderer/island/Island';
import { DockBar, type DockBarProps } from '../../src/renderer/pages/dock/DockBar';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';
import type { JarbasApi } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => localStorage.clear());
afterEach(cleanup);

const NOW = 1_700_000_000_000;
const voice: VoiceState = { phase: 'sleeping', mic: 'watching', enabled: true, muted: false, engines: { whisper: 'ready', piper: 'ready', wake: 'ready' }, settings: DEFAULT_VOICE_SETTINGS, items: [], devices: { inputs: [], outputs: [] } };
const state: UiState = { ...initialState, conn: 'open', voice };

function fakeApi() {
  const sent: unknown[] = [];
  const subs = new Set<(m: unknown) => void>();
  const api = { send: (m: unknown) => void sent.push(m), on: (cb: (m: unknown) => void) => (subs.add(cb), () => void subs.delete(cb)) } as unknown as JarbasApi;
  const push = (m: unknown) => act(() => void subs.forEach((cb) => cb(m)));
  const watched = () => sent.filter((m) => (m as { type: string }).type === 'world_watch').map((m) => (m as { on: boolean }).on);
  return { api, sent, push, watched };
}
const world = { type: 'hud_world', world: { omega: 3, headlines: [{ title: '<b>Manchete</b>', at: NOW }], stale: false } };

describe('canvas island: the hub', () => {
  function setup(over: Partial<IslandProps> = {}) {
    const a = fakeApi();
    const props: IslandProps = { state, api: a.api, minimized: [], onFocusSession: vi.fn(), confirm: vi.fn(async () => true), resolveProposal: vi.fn(async () => true), openDialog: vi.fn(), clock: () => NOW, trustedOnly: false, voice: { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn() }, ...over };
    const r = render(<Island {...props} />);
    const island = r.container.querySelector('[data-ui="island"]') as HTMLElement;
    act(() => void fireEvent.mouseEnter(island));
    return { ...a, ...r, props, island };
  }
  const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

  it('opens on Sessões; the world is watched only while its tab is open', () => {
    const t = setup();
    expect(screen.getByRole('tab', { name: 'Sessões' }).getAttribute('aria-selected')).toBe('true');
    expect(t.watched()).toEqual([]);
    tab('Mundo');
    expect(t.watched()).toEqual([true]);
    t.push(world);
    const line = t.container.querySelector('[data-ui="island-headline"]')!;
    expect(line.textContent).toContain('Manchete');
    expect(line.querySelector('b')).toBeNull();
    tab('Sessões');
    expect(t.watched()).toEqual([true, false]);
  });

  it('Agora offers mute, Tarefas and Painel', () => {
    const t = setup();
    tab('Agora');
    fireEvent.click(screen.getByRole('button', { name: 'Silenciar' }));
    expect(t.props.voice!.set).toHaveBeenCalledWith({ muted: true });
    fireEvent.click(screen.getByRole('button', { name: 'Painel' }));
    expect(t.props.openDialog).toHaveBeenCalledWith('hud');
  });
});

describe('dock: the quick panel', () => {
  function setup(over: Partial<DockBarProps> = {}) {
    const a = fakeApi();
    const props: DockBarProps = { state, api: a.api, conn: { state: 'open' }, confirm: vi.fn(async () => null), resolveProposal: vi.fn(async () => null), openDialog: vi.fn(), focusSession: vi.fn(), dismissPairedAlert: vi.fn(), onCanvasMode: vi.fn(), onRetry: vi.fn(), clock: () => NOW, trustedOnly: false, ...over };
    const r = render(<DockBar {...props} />);
    const clock = () => screen.getByRole('button', { name: /o painel rápido$/ });
    return { ...a, ...r, props, clock };
  }

  it('opens only on a click of the clock (never on hover) and closes with Esc', () => {
    const t = setup();
    act(() => void fireEvent.mouseEnter(t.clock()));
    expect(t.container.querySelector('.jk-hub')).toBeNull();
    fireEvent.click(t.clock());
    expect(t.container.querySelector('.jk-hub')).not.toBeNull();
    fireEvent.keyDown(t.clock(), { key: 'Escape' });
    expect(t.container.querySelector('.jk-hub')).toBeNull();
  });

  it('the open Menu takes the panel’s place', () => {
    const t = setup();
    fireEvent.click(t.clock());
    fireEvent.click(t.container.querySelector('.jk-menu-btn') as HTMLElement);
    expect(t.container.querySelector('.jk-hub')).toBeNull();
    expect(t.clock().getAttribute('aria-expanded')).toBe('false');
  });

  it('a waiting card takes the panel’s place', () => {
    const t = setup({ state: { ...state, pairedAlert: NOW } });
    expect(t.clock().getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(t.clock());
    expect(t.container.querySelector('.jk-hub')).toBeNull();
  });
});
