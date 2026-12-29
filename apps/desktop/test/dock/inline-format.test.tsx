// @vitest-environment jsdom
import { cleanup, render, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationPanel } from '../../src/renderer/dock/ConversationPanel';
import { InlineText, parseInline } from '../../src/renderer/dock/inline-format';

afterEach(cleanup);

describe('parseInline', () => {
  it('bold and code, the rest stays text', () => {
    expect(parseInline('Rodando **3 sessões** e `pnpm test` agora')).toEqual([
      { kind: 'text', text: 'Rodando ' },
      { kind: 'strong', text: '3 sessões' },
      { kind: 'text', text: ' e ' },
      { kind: 'code', text: 'pnpm test' },
      { kind: 'text', text: ' agora' },
    ]);
  });

  it('unbalanced markers stay literal (a streaming reply with an unclosed **)', () => {
    expect(parseInline('Veja **isto')).toEqual([{ kind: 'text', text: 'Veja **isto' }]);
    expect(parseInline('meia ` crase')).toEqual([{ kind: 'text', text: 'meia ` crase' }]);
    expect(parseInline('**')).toEqual([{ kind: 'text', text: '**' }]);
    expect(parseInline('a **** b')).toEqual([{ kind: 'text', text: 'a **** b' }]);
    expect(parseInline('**fecha\nna outra linha**')).toEqual([{ kind: 'text', text: '**fecha\nna outra linha**' }]);
  });

  it('bold becomes closed as soon as it closes; markup inside code is not interpreted', () => {
    expect(parseInline('**ok')).toEqual([{ kind: 'text', text: '**ok' }]);
    expect(parseInline('**ok**')).toEqual([{ kind: 'strong', text: 'ok' }]);
    expect(parseInline('`**x**`')).toEqual([{ kind: 'code', text: '**x**' }]);
  });

  it('is linear on hostile input', () => {
    for (const bad of ['*'.repeat(100_000), '`'.repeat(100_000), '**a'.repeat(40_000), '`a\n'.repeat(40_000), '** \n'.repeat(30_000)]) {
      const t = performance.now();
      const segs = parseInline(bad);
      expect(performance.now() - t).toBeLessThan(500);
      expect(segs.map((p) => p.text).join('').length).toBeGreaterThan(0);
    }
  });
});

describe('InlineText', () => {
  it('renders elements, never HTML', () => {
    const { container } = render(<InlineText text={'**<b>x</b>** `<i>`'} />);
    expect(container.querySelector('strong')?.textContent).toBe('<b>x</b>');
    expect(container.querySelector('code')?.textContent).toBe('<i>');
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('i')).toBeNull();
  });
});

describe('ConversationPanel announcements', () => {
  it('older pages are not announced: the log is off while they load and arrive, then polite again', () => {
    vi.useFakeTimers();
    const item = (id: number) => ({ id, kind: 'user' as const, text: `m${id}`, at: id });
    const panel = (items: ReturnType<typeof item>[], loading: boolean) => <ConversationPanel items={items} hasMore loadingOlder={loading} onReachTop={() => {}} />;
    const r = render(panel([item(2)], false));
    const live = () => r.getByRole('log').getAttribute('aria-live');
    expect(live()).toBe('polite');
    r.rerender(panel([item(2)], true));
    expect(live()).toBe('off');
    r.rerender(panel([item(1), item(2)], false));
    expect(live()).toBe('off');
    act(() => void vi.advanceTimersByTime(1_000));
    expect(live()).toBe('polite');
    vi.useRealTimers();
  });
});

describe('ConversationPanel formatting scope', () => {
  it('formats the brain reply only; the user line stays literal', () => {
    const items = [
      { id: 1, kind: 'user' as const, text: 'diga **oi**', at: 1 },
      { id: 2, kind: 'jarbas' as const, text: 'Tem **2** rodando', at: 2 },
      { id: 3, kind: 'jarbas' as const, text: 'Veja **aberto', at: 3, partial: true },
    ];
    const { container } = render(<ConversationPanel items={items} hasMore={false} loadingOlder={false} onReachTop={() => {}} />);
    expect(container.querySelectorAll('strong')).toHaveLength(1);
    expect(container.querySelector('.jd-msg.me')?.textContent).toBe('diga **oi**');
    expect(container.querySelector('.jd-partial')?.textContent).toBe('Veja **aberto');
  });
});
