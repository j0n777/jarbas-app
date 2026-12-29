// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MainToRenderer } from '../../src/shared/ipc';
import { Dock, type DockProps } from '../../src/renderer/dock/Dock';
import { ERROR_STAGE_MS } from '../../src/renderer/dock/model';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg } as MainToRenderer);
const run = (actions: UiAction[], from: UiState = { ...initialState, conn: 'open' }) => actions.reduce(reduce, from);
const quiet = (): UiState => ({ ...initialState, conn: 'open' });

type TestProps = Omit<DockProps, 'conversation' | 'caption' | 'modalOpen' | 'history'> & { state: UiState };
function D({ state, ...rest }: TestProps) {
  return <Dock conversation={state.conversation} caption={state.caption} history={state.history} modalOpen={state.dialog !== undefined} {...rest} />;
}

function setup(over: Partial<TestProps> = {}) {
  const props: TestProps = {
    state: quiet(),
    say: vi.fn(() => Promise.resolve(true)),
    newConversation: vi.fn(() => Promise.resolve(null)),
    loadOlder: vi.fn(() => Promise.resolve({ messages: [], conversations: [], current: null, hasMore: false })),
    search: vi.fn(() => Promise.resolve({ hits: [] })),
    deleteConversation: vi.fn(() => Promise.resolve({ messages: 0 })),
    deleteAll: vi.fn(() => Promise.resolve({ conversations: 0, messages: 0 })),
    openMemories: vi.fn(),
    stop: vi.fn(() => Promise.resolve(true)),
    dispatch: vi.fn(),
    ...over,
  };
  const r = render(<D {...props} />);
  const bar = () => r.container.querySelector('[data-ui="dock"]') as HTMLElement;
  const toggle = () => screen.getByRole('button', { name: /conversa com o Jarbas/i });
  const reactor = () => r.container.querySelector('.jd-reactor') as HTMLElement;
  return { ...r, props, bar, toggle, reactor };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Dock: centre stage', () => {
  it('at rest it is the small bar; listening / thinking / speaking put the big reactor on the stage, and quiet brings the bar back', () => {
    const t = setup();
    expect(t.bar().dataset.stage).toBeUndefined();
    expect(t.reactor().classList.contains('jd-reactor-stage')).toBe(false);
    t.rerender(<D {...t.props} state={run([push({ type: 'brain_status', status: 'thinking' })])} />);
    expect(t.bar().dataset.stage).toBe('true');
    expect(t.reactor().classList.contains('jd-reactor-stage')).toBe(true);
    expect(t.reactor().dataset.state).toBe('thinking');
    t.rerender(<D {...t.props} state={quiet()} listening />);
    expect(t.bar().dataset.stage).toBe('true');
    expect(t.reactor().dataset.state).toBe('listening');
    t.rerender(<D {...t.props} state={quiet()} speaking />);
    expect(t.bar().dataset.stage).toBe('true');
    expect(t.reactor().dataset.state).toBe('speaking');
    t.rerender(<D {...t.props} state={quiet()} />);
    expect(t.bar().dataset.stage).toBeUndefined();
    expect(t.reactor().classList.contains('jd-reactor-stage')).toBe(false);
  });

  it('an error keeps the stage for a moment, then the bar returns (still red)', () => {
    vi.useFakeTimers();
    const t = setup({ voiceError: 'não enviado' });
    expect(t.bar().dataset.stage).toBe('true');
    act(() => void vi.advanceTimersByTime(ERROR_STAGE_MS + 50));
    expect(t.bar().dataset.stage).toBeUndefined();
    expect(t.reactor().dataset.state).toBe('error');
  });

  it('the open conversation keeps the bar; closing shrinks the panel (inert), then removes it; reopening during the collapse keeps it', () => {
    vi.useFakeTimers();
    const t = setup();
    fireEvent.click(t.toggle());
    expect(t.bar().dataset.stage).toBeUndefined();
    expect(t.bar().parentElement?.hasAttribute('data-open')).toBe(true);
    fireEvent.click(t.toggle());
    const closing = document.querySelector('.jd-panel.is-closing');
    expect(closing).not.toBeNull();
    expect(closing?.hasAttribute('inert')).toBe(true);
    act(() => void vi.advanceTimersByTime(400));
    expect(document.querySelector('.jd-panel')).toBeNull();
    fireEvent.click(t.toggle());
    fireEvent.click(t.toggle());
    fireEvent.click(t.toggle());
    expect(document.querySelector('.jd-panel:not(.is-closing)')).not.toBeNull();
    act(() => void vi.advanceTimersByTime(400));
    expect(document.querySelector('.jd-panel')).not.toBeNull();
  });

  it('the big reactor floats above the open panel: on an empty canvas always, with windows only while Jarbas is busy', () => {
    const t = setup();
    fireEvent.click(t.toggle());
    expect(document.querySelector('.jd-float .jo-stage')).not.toBeNull();
    t.rerender(<D {...t.props} windows />);
    expect(document.querySelector('.jd-float')).toBeNull();
    t.rerender(<D {...t.props} windows speaking />);
    expect(document.querySelector('.jd-float .jo-stage')).not.toBeNull();
    expect(t.bar().dataset.stage).toBeUndefined();
  });

  it('with windows open the stage is marked compact (small, above the bar, no veil)', () => {
    const t = setup({ windows: true, speaking: true });
    expect(t.bar().dataset.stage).toBe('true');
    expect(t.bar().parentElement?.hasAttribute('data-compact')).toBe(true);
  });

  it('a card waiting for a click hides the big reactor, open or closed', () => {
    const t = setup({ pending: true, speaking: true });
    expect(t.bar().dataset.stage).toBeUndefined();
    fireEvent.click(t.toggle());
    expect(document.querySelector('.jd-float')).toBeNull();
    expect(t.bar().parentElement?.hasAttribute('data-pending')).toBe(true);
  });

  it('the panel has a visible "Fechar (Esc)" button that closes it', () => {
    const t = setup();
    fireEvent.click(t.toggle());
    fireEvent.click(screen.getByRole('button', { name: 'Fechar (Esc)' }));
    expect(t.bar().parentElement?.querySelector('.jd-panel:not(.is-closing)')).toBeNull();
  });
});
