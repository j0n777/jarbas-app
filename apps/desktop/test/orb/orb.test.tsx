// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrbStage } from '../../src/renderer/orb/Orb';
import { OrbMini, OrbPanel, type OrbView, ORB_OUT_MS, useOrbView } from '../../src/renderer/orb/OrbDock';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';
import { useOrbPresence } from '../../src/renderer/orb/hooks';
import { ORB_BARS, ORB_IDLE_MS } from '../../src/renderer/orb/model';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Presence({ active }: { active: boolean }) {
  return <span data-testid="p">{useOrbPresence(active) ? 'expanded' : 'collapsed'}</span>;
}
const presence = () => screen.getByTestId('p').textContent;

describe('useOrbPresence (expands when active, collapses ~4 s after)', () => {
  it('stays expanded for ORB_IDLE_MS after the activity stops, then collapses; activity again cancels the countdown', () => {
    vi.useFakeTimers();
    const r = render(<Presence active />);
    expect(presence()).toBe('expanded');
    r.rerender(<Presence active={false} />);
    act(() => void vi.advanceTimersByTime(ORB_IDLE_MS - 100));
    expect(presence()).toBe('expanded');
    // activity resumes just before the end: the countdown starts over
    r.rerender(<Presence active />);
    act(() => void vi.advanceTimersByTime(ORB_IDLE_MS));
    expect(presence()).toBe('expanded');
    r.rerender(<Presence active={false} />);
    act(() => void vi.advanceTimersByTime(ORB_IDLE_MS + 10));
    expect(presence()).toBe('collapsed');
  });
  it('an orb that never was active starts collapsed', () => {
    render(<Presence active={false} />);
    expect(presence()).toBe('collapsed');
  });
});

const bars = (c: HTMLElement) => [...c.querySelectorAll<SVGRectElement>('.jo-bar')];

describe('OrbStage', () => {
  it('draws the spectrum ring, the glyph of the state and the transcript — and no state word', () => {
    const r = render(<OrbStage state="listening" line={{ who: 'user', text: 'abre o', partial: 'projeto' }} />);
    expect(bars(r.container)).toHaveLength(ORB_BARS);
    expect(r.container.querySelector('.jo-glyph')?.getAttribute('data-glyph')).toBe('mic');
    expect(r.container.querySelector('.jd-cap-final')?.textContent).toBe('abre o');
    expect(r.container.querySelector('.jd-cap-partial')?.textContent).toBe('projeto');
    expect(r.container.querySelector('.jd-cap-lbl')).toBeNull();
    expect(r.container.textContent).not.toMatch(/ouvindo|pensando|falando/i);
  });
  it('thinking and speaking: glyph per state; speaking shows the reply; an empty line shows nothing (no hint text)', () => {
    const r = render(<OrbStage state="thinking" line={{ who: 'none' }} />);
    expect(r.container.querySelector('.jo-glyph')?.getAttribute('data-glyph')).toBe('dots');
    expect(r.container.querySelector('.jd-cap-empty')).toBeNull();
    expect(r.container.textContent).not.toMatch(/pensando/i);
    r.rerender(<OrbStage state="speaking" line={{ who: 'jarbas', text: 'Pronto, abri.' }} />);
    expect(r.container.querySelector('.jo-glyph')?.getAttribute('data-glyph')).toBe('wave');
    expect(r.container.querySelector('.jd-cap-jarbas')?.textContent).toContain('Pronto, abri.');
  });
  it('a standing notice is the only label', () => {
    const r = render(<OrbStage state="listening" line={{ who: 'none' }} notice="ouvindo · transcrição em CPU" />);
    expect(r.container.querySelector('.jd-cap-lbl')?.textContent).toBe('ouvindo · transcrição em CPU');
  });
  it('with a mic level the bars follow it: louder → taller; listening without a level breathes; idle is still', () => {
    vi.useFakeTimers();
    const scale = (el: Element) => Number(/scaleY\(([\d.]+)\)/.exec((el as SVGElement).style.transform)?.[1]);
    const sum = (c: HTMLElement) => bars(c).reduce((a, b) => a + scale(b), 0);
    const quiet = render(<OrbStage state="listening" line={{ who: 'none' }} level={0.02} />);
    act(() => void vi.advanceTimersByTime(600));
    const quietSum = sum(quiet.container);
    cleanup();
    const loud = render(<OrbStage state="listening" line={{ who: 'none' }} level={0.95} />);
    act(() => void vi.advanceTimersByTime(600));
    expect(sum(loud.container)).toBeGreaterThan(quietSum * 2);
    cleanup();
    const idle = render(<OrbStage state="idle" line={{ who: 'none' }} />);
    expect(sum(idle.container) / ORB_BARS).toBeCloseTo(0.06, 2);
  });
  it('the spectrum loop is cancelled on unmount (an idle/hidden orb schedules no frames)', () => {
    vi.useFakeTimers();
    const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame');
    const r = render(<OrbStage state="speaking" line={{ who: 'none' }} />);
    act(() => void vi.advanceTimersByTime(100));
    r.unmount();
    expect(cancel).toHaveBeenCalled();
    cancel.mockRestore();
  });
  it('reduced motion: no loop at all, a still ring', () => {
    vi.useFakeTimers();
    const mm = vi.fn().mockImplementation(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal('matchMedia', mm);
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame');
    const r = render(<OrbStage state="listening" line={{ who: 'none' }} level={0.9} />);
    act(() => void vi.advanceTimersByTime(300));
    expect(raf).not.toHaveBeenCalled();
    expect(bars(r.container)[0]!.style.transform).toBe('scaleY(0.220)');
    raf.mockRestore();
    vi.unstubAllGlobals();
  });
});

function Probe({ state }: { state: UiState }) {
  return <span data-testid="c">{String(useOrbView(state).confirm)}</span>;
}
describe("useOrbView.confirm (the island orb's amber)", () => {
  it('true while a brain request or a permission card is pending, false otherwise', () => {
    const r = render(<Probe state={initialState} />);
    expect(screen.getByTestId('c').textContent).toBe('false');
    r.rerender(<Probe state={{ ...initialState, permissionCards: [{ id: 'p1', tool: 'Bash', summary: 'ls' } as never] }} />);
    expect(screen.getByTestId('c').textContent).toBe('true');
    r.rerender(<Probe state={{ ...initialState, approvals: [{ id: 'b1', summary: 'abrir', createdAt: 1, expiresAt: Date.now() + 60_000 } as never] }} />);
    expect(screen.getByTestId('c').textContent).toBe('true');
  });
});

const view = (over: Partial<OrbView> = {}): OrbView => ({ state: 'idle', line: { who: 'none' }, expanded: false, ...over });

describe('OrbMini / OrbPanel (the system mode dock)', () => {
  it('collapsed: only the small idle orb, which opens the canvas; expanded: the panel instead, which opens it too', () => {
    const open = vi.fn();
    const r = render(
      <>
        <OrbMini view={view()} onOpen={open} />
        <OrbPanel view={view()} onOpen={open} />
      </>,
    );
    expect(r.container.querySelector('[data-ui="orb"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /abrir o canvas/i }));
    expect(open).toHaveBeenCalledTimes(1);
    r.rerender(
      <>
        <OrbMini view={view({ expanded: true, state: 'listening' })} onOpen={open} />
        <OrbPanel view={view({ expanded: true, state: 'listening', line: { who: 'user', text: 'oi' } })} onOpen={open} />
      </>,
    );
    expect(r.container.querySelector('.jk-orb-mini')).toBeNull();
    expect(r.container.querySelector('[data-ui="orb"] .jd-cap-final')?.textContent).toBe('oi');
    fireEvent.click(screen.getByRole('button', { name: /abrir o canvas/i }));
    expect(open).toHaveBeenCalledTimes(2);
  });
  it('the small orb turns amber (data-state="confirm") while a card waits; an error stays red; without a card it follows the state', () => {
    const mini = (v: OrbView) => render(<OrbMini view={v} onOpen={() => {}} />).container.querySelector('.jk-orb-core')?.getAttribute('data-state');
    expect(mini(view({ confirm: true }))).toBe('confirm');
    cleanup();
    expect(mini(view({ confirm: true, state: 'error' }))).toBe('error');
    cleanup();
    expect(mini(view({ confirm: false }))).toBe('idle');
    cleanup();
    expect(mini(view())).toBe('idle');
  });
  it('collapsing keeps the panel (inert) for the exit animation, then removes it', () => {
    vi.useFakeTimers();
    const r = render(<OrbPanel view={view({ expanded: true, state: 'speaking', line: { who: 'jarbas', text: 'ok' } })} onOpen={() => {}} />);
    r.rerender(<OrbPanel view={view({ expanded: false, state: 'idle' })} onOpen={() => {}} />);
    const closing = r.container.querySelector('.jk-orb.is-closing');
    expect(closing).not.toBeNull();
    expect(closing?.hasAttribute('inert')).toBe(true);
    act(() => void vi.advanceTimersByTime(ORB_OUT_MS + 20));
    expect(r.container.querySelector('[data-ui="orb"]')).toBeNull();
  });
});
