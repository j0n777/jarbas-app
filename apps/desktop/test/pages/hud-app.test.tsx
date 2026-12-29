// @vitest-environment jsdom
import { DEFAULT_VOICE_SETTINGS } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HUD_REQUEST_TYPES, RENDERER_TYPES_FOR } from '../../src/main/windows/routing';
import { onEffects3dMessage, resetEffects3d } from '../../src/renderer/orb/effects3d';
import { HudApp } from '../../src/renderer/pages/hud/HudApp';
import { createHudHost } from '../../src/renderer/pages/hud/host';
import { HudSounds } from '../../src/renderer/pages/hud/sounds';
import type { MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no WebGL: the core is a stub that shows what it was given
const core = vi.hoisted(() => ({ props: [] as Record<string, unknown>[] }));
vi.mock('../../src/renderer/orb/Core3D', () => ({
  Core3D: (p: Record<string, unknown>) => {
    core.props.push(p);
    return <div data-testid="core3d" data-state={String(p.state)} />;
  },
}));

beforeEach(() => {
  // jsdom has no 2D canvas: the animation loop simply has nothing to draw on
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  core.props.length = 0;
  resetEffects3d();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const session = (id: string, status: 'running' | 'waiting_user' | 'done', over: Record<string, unknown> = {}) => ({ id, nodeId: 'n', role: 'worker' as const, status, createdAt: Number(id.replace(/\D/g, '')), updatedAt: 1, kind: 'pty' as const, preset: 'claude-code', projectRoot: 'C:\\code\\proj', title: `sessão ${id}`, ...over });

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
  const emit = (m: MainToRenderer) =>
    act(() => {
      for (const cb of [...listeners]) cb(m);
    });
  return { api, sent, emit };
}

function mount(sessions: ReturnType<typeof session>[] = []) {
  const f = fakeApi();
  const host = createHudHost(f.api);
  const sounds = new HudSounds(() => undefined);
  const view = render(<HudApp host={host} sounds={sounds} />);
  f.emit({ type: 'conn', state: 'open' });
  const idOf = (t: string) => f.sent.flatMap((m) => (m.type === 'request' && m.req.type === t ? [m.id] : []))[0] ?? '';
  f.emit({ type: 'response', id: idOf('list_sessions'), ok: true, result: sessions });
  return { ...f, host, view, sounds, idOf };
}

describe('HudApp: what is on screen', () => {
  it('shows the session panels (name, project, preset, state), the lists and the clock', () => {
    const t = mount([session('s1', 'running'), session('s2', 'waiting_user'), session('s3', 'done')]);
    const p1 = document.querySelector('[data-session="s1"]') as HTMLElement;
    expect(p1.dataset.state).toBe('rodando');
    expect(within(p1).getByText('sessão s1')).toBeTruthy();
    expect(within(p1).getByText(/proj · claude-code/)).toBeTruthy();
    expect((document.querySelector('[data-session="s2"]') as HTMLElement).dataset.state).toBe('aguardando');
    // a finished session has no panel
    expect(document.querySelector('[data-session="s3"]')).toBeNull();
    expect(screen.getByLabelText('Tarefas ativas')).toBeTruthy();
    expect(screen.getByLabelText('Próximas rotinas')).toBeTruthy();
    expect(screen.getByLabelText('Cartões pendentes')).toBeTruthy();
    expect(screen.getByLabelText('Conversa')).toBeTruthy();
    expect(document.querySelector('.hud-time')?.textContent).toMatch(/^\d\d:\d\d$/);
    t.view.unmount();
  });

  it('the last output line of a session shows as plain text (escape sequences out, markup stays text)', async () => {
    const t = mount([session('s1', 'running')]);
    t.emit({ type: 'push', msg: { type: 'event', stored: { seq: 1, sessionId: 's1', ts: 1, event: { type: 'output', text: 'antes\r\n\u001b[32m<b>compilando</b>\u001b[0m 42%\r\n' } } } } as MainToRenderer);
    await waitFor(() => expect(document.querySelector('[data-session="s1"] .hud-session-line')?.textContent).toBe('<b>compilando</b> 42%'), { timeout: 3000 });
    expect(document.querySelector('[data-session="s1"] .hud-session-line b')).toBeNull();
  });

  it('the stats arrive from main and are printed', () => {
    const t = mount();
    expect(screen.getByLabelText('Sistema').textContent).toContain('—');
    t.emit({ type: 'hud_stats', stats: { cpu: 37, memUsedPct: 50, memUsedMb: 8192, memTotalMb: 16384 } });
    expect(screen.getByLabelText('Sistema').textContent).toContain('37%');
    expect(screen.getByLabelText('Sistema').textContent).toContain('8.0 de 16 GB');
    // no GPU source: nothing about it
    expect(screen.getByLabelText('Sistema').textContent).not.toContain('GPU');
    t.emit({ type: 'hud_stats', stats: { cpu: 37, memUsedPct: 50, memUsedMb: 8192, memTotalMb: 16384, gpu: 64 } });
    expect(screen.getByLabelText('Sistema').textContent).toContain('GPU 64%');
  });

  it('a bridge wait shows with its seconds and no button, and goes with its final state', () => {
    const t = mount();
    const wait = { id: 'w1', bridge: 'hermes', target: 'pesquisa', origin: 'brain', state: 'waiting', startedAt: Date.now(), limitMs: 80_000 };
    t.emit({ type: 'push', msg: { type: 'bridge_wait', wait } } as unknown as MainToRenderer);
    const shown = document.querySelector('.hud-center .bw') as HTMLElement;
    expect(shown.textContent).toContain('Esperando o Hermes (perfil pesquisa)…');
    expect(within(shown).queryAllByRole('button')).toHaveLength(0);
    expect(screen.getByTestId('core3d').dataset.state).toBe('thinking');
    t.emit({ type: 'push', msg: { type: 'bridge_wait', wait: { ...wait, state: 'done' } } } as unknown as MainToRenderer);
    expect(document.querySelector('.hud-center .bw')).toBeNull();
  });
  it('the core state follows the derived state: a pending card makes it "confirm" (amber)', () => {
    const t = mount();
    t.emit({ type: 'voice_state', state: { phase: 'sleeping', mic: 'watching', enabled: true, muted: false, engines: { whisper: 'ready', piper: 'ready', wake: 'ready' }, settings: DEFAULT_VOICE_SETTINGS, items: [], devices: { inputs: [], outputs: [] } } } as MainToRenderer);
    expect(screen.getByTestId('core3d').dataset.state).toBe('idle');
    t.emit({ type: 'push', msg: { type: 'permission_card', card: { id: 'p1', tool: 'Bash', summary: 'ls', sessionId: 's1', createdAt: 1, expiresAt: Date.now() + 60_000 } } } as unknown as MainToRenderer);
    expect(screen.getByTestId('core3d').dataset.state).toBe('confirm');
  });
});

describe('HudApp: Mundo agora', () => {
  it('empty, then the indexes and the headlines as plain text with place and age, then stale', () => {
    const t = mount();
    const section = screen.getByLabelText('Mundo agora');
    expect(section.textContent).toContain('Sem manchetes por agora');
    expect(section.textContent).toContain('fonte: endtimes.live');
    // the clock on screen is up to a second behind
    const at = Date.now() - 12.5 * 60_000;
    t.emit({ type: 'hud_world', world: { omega: 3, tension: 4, headlines: [{ title: '<a href="x">Khartoum</a>', place: 'Sudan', at }], stale: false } });
    expect(section.textContent).toContain('Índice Ω 3 de 5 · tensão 4 de 5');
    expect(section.textContent).toContain('<a href="x">Khartoum</a>');
    expect(section.textContent).toContain('Sudan');
    expect(section.textContent).toContain('há 12 min');
    expect(section.querySelector('a, button')).toBeNull();
    expect(section.textContent).not.toContain('sem atualização');
    t.emit({ type: 'hud_world', world: { headlines: [], stale: true } });
    expect(section.textContent).toContain('sem atualização');
    expect(section.textContent).toContain('Sem manchetes por agora');
    expect(section.textContent).not.toContain('Índice');
  });
});

describe('HudApp: it reads, and only the click focuses a session', () => {
  it('every message it sends is in the HUD allowlist; the requests are the read-only lists; output:sync is first', () => {
    const t = mount([session('s1', 'running')]);
    fireEvent.click(document.querySelector('[data-session="s1"]') as HTMLElement);
    fireEvent.keyDown(window, { key: 'Escape' });
    for (const m of t.sent) {
      expect(RENDERER_TYPES_FOR.hud.has(m.type), m.type).toBe(true);
      if (m.type === 'request') expect(HUD_REQUEST_TYPES.has(m.req.type), m.req.type).toBe(true);
    }
    expect(t.sent[0]).toEqual({ type: 'output:sync' });
  });
  it('a click on a panel sends session_focus with its id; Esc sends hud_close', () => {
    const t = mount([session('s1', 'running'), session('s2', 'running')]);
    fireEvent.click(document.querySelector('[data-session="s2"]') as HTMLElement);
    expect(t.sent.filter((m) => m.type === 'session_focus')).toEqual([{ type: 'session_focus', sessionId: 's2' }]);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(t.sent.filter((m) => m.type === 'hud_close')).toHaveLength(1);
  });
  it('the cards are read-only: no button decides anything', () => {
    const t = mount();
    t.emit({ type: 'push', msg: { type: 'permission_card', card: { id: 'p1', tool: 'Bash', summary: 'ls', sessionId: 's1', createdAt: 1, expiresAt: Date.now() + 60_000 } } } as unknown as MainToRenderer);
    const section = screen.getByLabelText('Cartões pendentes');
    expect(within(section).queryAllByRole('button')).toHaveLength(0);
    expect(section.textContent).toContain('Bash: ls');
  });
});

describe('HudApp: Efeitos 3D', () => {
  it('ligado: the 3D core, the camera lean and the sounds toggle (off)', () => {
    const t = mount();
    expect(screen.getByTestId('core3d')).toBeTruthy();
    t.emit({ type: 'hud_look', x: 0.5 });
    expect((core.props.at(-1) as { tilt: number }).tilt).toBe(0.5);
    const sounds = screen.getByRole('button', { name: /Sons: desligados/ });
    expect(sounds.getAttribute('aria-pressed')).toBe('false');
    expect(t.sounds.enabled).toBe(false);
  });
  it('the open palm freezes the core, and it lets go after 2 s', () => {
    vi.useFakeTimers();
    try {
      const t = mount();
      act(() => void t.emit({ type: 'hud_palm' }));
      expect((core.props.at(-1) as { frozen: boolean }).frozen).toBe(true);
      act(() => void vi.advanceTimersByTime(2200));
      expect((core.props.at(-1) as { frozen: boolean }).frozen).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it('desligado: a static ring, no 3D core, no camera lean, no sounds toggle — and the panels still work', () => {
    onEffects3dMessage({ type: 'appearance', mode: 'canvas', effects3d: 'desligado' });
    const t = mount([session('s1', 'running')]);
    expect(screen.queryByTestId('core3d')).toBeNull();
    expect(document.querySelector('svg.hud-ring')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sons/ })).toBeNull();
    expect(document.querySelector('.hud')?.getAttribute('data-effects')).toBe('off');
    t.emit({ type: 'hud_look', x: 0.9 });
    expect(document.querySelector('[data-session="s1"]')).toBeTruthy();
  });
  it('leve: the core stays, with the light quality and no opening sequence', () => {
    onEffects3dMessage({ type: 'appearance', mode: 'canvas', effects3d: 'leve' });
    mount();
    expect((core.props.at(-1) as { quality: string }).quality).toBe('light');
    expect(document.querySelector('.hud')?.hasAttribute('data-booting')).toBe(false);
  });
  it('ligado: the opening is marked on the page while it runs', () => {
    mount();
    const hud = document.querySelector('.hud') as HTMLElement;
    expect(hud.hasAttribute('data-booting')).toBe(true);
  });
  it('a WebGL failure falls back to the static ring', () => {
    const t = mount();
    const p = core.props.at(-1) as { onFail: () => void };
    act(() => p.onFail());
    expect(screen.queryByTestId('core3d')).toBeNull();
    expect(document.querySelector('svg.hud-ring')).toBeTruthy();
    t.view.unmount();
  });
});

describe('HudApp: closing the single-display overlay', () => {
  it('a HUD that has the focus shows "✕ Fechar (Esc)", which sends hud_close; one that never had it shows none', () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const t = mount();
    expect(screen.queryByRole('button', { name: /Fechar/ })).toBeNull();
    act(() => void window.dispatchEvent(new Event('focus')));
    fireEvent.click(screen.getByRole('button', { name: /Fechar \(Esc\)/ }));
    expect(t.sent).toContainEqual({ type: 'hud_close' });
  });
});
