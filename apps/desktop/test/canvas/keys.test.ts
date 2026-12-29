import { describe, expect, it } from 'vitest';
import { MAX_SEND_KEYS, clampTermSize, isReservedShortcut, splitKeys, terminalClipboardAction, terminalHandlesKey, windowShortcut } from '../../src/renderer/canvas/keys';
import { statusBadge } from '../../src/renderer/canvas/status';
import { createDebounce } from '../../src/renderer/canvas/debounce';

describe('send_keys splitting', () => {
  it('keeps small input whole', () => {
    expect(splitKeys('ls\r')).toEqual(['ls\r']);
    expect(splitKeys('')).toEqual([]);
  });

  it('splits a paste over 10k into ordered pieces within the protocol limit', () => {
    expect(MAX_SEND_KEYS).toBe(10_000);
    const big = 'x'.repeat(25_001);
    const parts = splitKeys(big);
    expect(parts.map((p) => p.length)).toEqual([10_000, 10_000, 5_001]);
    expect(parts.join('')).toBe(big);
  });

  it('never splits a surrogate pair', () => {
    const s = `${'a'.repeat(9_999)}😀b`;
    const parts = splitKeys(s);
    expect(parts.join('')).toBe(s);
    for (const p of parts) {
      expect(p.length).toBeGreaterThan(0);
      expect(p.length).toBeLessThanOrEqual(10_000);
      const last = p.charCodeAt(p.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
  });
});

describe('reserved shortcuts', () => {
  const k = (key: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  });

  it('Ctrl+J and Ctrl+N (and Cmd on macOS) are kept for the app', () => {
    expect(isReservedShortcut(k('j', { ctrlKey: true }))).toBe(true);
    expect(isReservedShortcut(k('J', { ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isReservedShortcut(k('n', { ctrlKey: true }))).toBe(true);
    expect(isReservedShortcut(k('n', { metaKey: true }))).toBe(true);
  });

  it('terminalHandlesKey: by default (canvas) the reserved shortcuts stay with the app; a window with no app shortcuts (session page) gives them to the pty', () => {
    expect(terminalHandlesKey(k('j', { ctrlKey: true }))).toBe(false);
    expect(terminalHandlesKey(k('n', { ctrlKey: true }), true)).toBe(false);
    expect(terminalHandlesKey(k('c', { ctrlKey: true }))).toBe(true);
    expect(terminalHandlesKey(k('j', { ctrlKey: true }), false)).toBe(true);
    expect(terminalHandlesKey(k('n', { metaKey: true }), false)).toBe(true);
  });

  it('everything else goes to the terminal', () => {
    expect(isReservedShortcut(k('j'))).toBe(false);
    expect(isReservedShortcut(k('c', { ctrlKey: true }))).toBe(false);
    expect(isReservedShortcut(k('n', { ctrlKey: true, altKey: true }))).toBe(false);
  });
});

describe('terminal size', () => {
  it('clamps to the protocol bounds and rejects nonsense', () => {
    expect(clampTermSize(80, 24)).toEqual({ cols: 80, rows: 24 });
    expect(clampTermSize(2, 1)).toEqual({ cols: 10, rows: 5 });
    expect(clampTermSize(9999, 9999)).toEqual({ cols: 500, rows: 200 });
    expect(clampTermSize(Number.NaN, 24)).toBeUndefined();
    expect(clampTermSize(80.7, 24.2)).toEqual({ cols: 80, rows: 24 });
  });
});

describe('status badge', () => {
  it('maps daemon statuses to the mockup labels and tones', () => {
    expect(statusBadge('running')).toEqual({ label: 'rodando', tone: 'busy' });
    expect(statusBadge('starting')).toEqual({ label: 'iniciando', tone: 'busy' });
    expect(statusBadge('waiting_user')).toEqual({ label: 'aguardando você', tone: 'wait' });
    expect(statusBadge('stalled')).toEqual({ label: 'ociosa', tone: 'idle' });
    expect(statusBadge('stopped')).toEqual({ label: 'parada', tone: 'off' });
    expect(statusBadge('done')).toEqual({ label: 'concluída', tone: 'off' });
    expect(statusBadge('error')).toEqual({ label: 'erro', tone: 'error' });
  });
});

describe('debounce', () => {
  it('runs once with the last value after the quiet period; flush and cancel work', () => {
    const timers: { fn: () => void; ms: number; live: boolean }[] = [];
    const schedule = (fn: () => void, ms: number) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    };
    const seen: number[] = [];
    const d = createDebounce((v: number) => seen.push(v), 150, schedule);
    d.call(1);
    d.call(2);
    d.call(3);
    expect(timers.filter((t) => t.live)).toHaveLength(1);
    expect(timers.at(-1)!.ms).toBe(150);
    for (const t of timers.filter((x) => x.live)) {
      t.live = false;
      t.fn();
    }
    expect(seen).toEqual([3]);
    d.call(4);
    d.flush();
    expect(seen).toEqual([3, 4]);
    d.flush();
    expect(seen).toEqual([3, 4]);
    d.call(5);
    d.cancel();
    expect(timers.filter((t) => t.live)).toHaveLength(0);
    expect(seen).toEqual([3, 4]);
  });
});

describe('window and clipboard shortcuts (Lote F)', () => {
  const k = (key: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

  it('windowShortcut: Ctrl+Tab / Ctrl+Shift+Tab cycle, Ctrl+Shift+W closes; plain Ctrl+W stays with the shell', () => {
    expect(windowShortcut(k('Tab', { ctrlKey: true }))).toBe('next');
    expect(windowShortcut(k('Tab', { ctrlKey: true, shiftKey: true }))).toBe('prev');
    expect(windowShortcut(k('W', { ctrlKey: true, shiftKey: true }))).toBe('close');
    expect(windowShortcut(k('Tab', { metaKey: true }))).toBe('next');
    expect(windowShortcut(k('w', { ctrlKey: true }))).toBeUndefined();
    expect(windowShortcut(k('Tab'))).toBeUndefined();
    expect(windowShortcut(k('Tab', { ctrlKey: true, altKey: true }))).toBeUndefined();
  });

  it('the window shortcuts stay with the app on the canvas (xterm lets them bubble) and reach the pty in a session page', () => {
    expect(terminalHandlesKey(k('Tab', { ctrlKey: true }))).toBe(false);
    expect(terminalHandlesKey(k('W', { ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(terminalHandlesKey(k('w', { ctrlKey: true }))).toBe(true);
    expect(terminalHandlesKey(k('Tab', { ctrlKey: true }), false)).toBe(true);
  });

  it('terminalClipboardAction: Ctrl+C copies only with a selection (else it is the interrupt); Ctrl+Shift+C always; Ctrl+Shift+A selects all', () => {
    expect(terminalClipboardAction(k('c', { ctrlKey: true }), false)).toBeUndefined();
    expect(terminalClipboardAction(k('c', { ctrlKey: true }), true)).toBe('copy');
    expect(terminalClipboardAction(k('C', { ctrlKey: true, shiftKey: true }), false)).toBe('copy');
    expect(terminalClipboardAction(k('C', { metaKey: true }), true)).toBe('copy');
    expect(terminalClipboardAction(k('A', { ctrlKey: true, shiftKey: true }), false)).toBe('select_all');
    expect(terminalClipboardAction(k('a', { ctrlKey: true }), true)).toBeUndefined();
    expect(terminalClipboardAction(k('v', { ctrlKey: true }), true)).toBeUndefined();
    expect(terminalClipboardAction(k('c', { ctrlKey: true, altKey: true }), true)).toBeUndefined();
  });
});
