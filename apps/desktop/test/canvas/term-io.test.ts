import { describe, expect, it, vi } from 'vitest';
import { connectTermIO } from '../../src/renderer/canvas/term-io';
import { createWriteBatcher } from '../../src/renderer/canvas/write-batcher';

/** A fake xterm: answers a cursor position query (ESC[6n) found in what it parses, like the real one does. */
function fakeTerm() {
  const listeners = new Set<(d: string) => void>();
  const binary = new Set<(d: string) => void>();
  const pending: (() => void)[] = [];
  const written: string[] = [];
  return {
    written,
    write(data: string, done: () => void) {
      written.push(data);
      // the parser runs and the terminal answers queries BEFORE the write callback fires
      if (data.includes('\x1b[6n')) for (const l of listeners) l('\x1b[12;1R');
      pending.push(done);
    },
    onData(cb: (d: string) => void) {
      listeners.add(cb);
      return { dispose: () => listeners.delete(cb) };
    },
    onBinary(cb: (d: string) => void) {
      binary.add(cb);
      return { dispose: () => binary.delete(cb) };
    },
    /** xterm reports a legacy (X10) mouse event. */
    report(d: string) {
      for (const l of binary) l(d);
    },
    /** The user types. */
    type(d: string) {
      for (const l of listeners) l(d);
    },
    /** xterm finishes parsing what was written so far. */
    finish() {
      while (pending.length > 0) pending.shift()!();
    },
  };
}

function frames() {
  let q: (() => void)[] = [];
  return {
    schedule: (cb: () => void) => {
      q.push(cb);
      return () => {
        q = q.filter((c) => c !== cb);
      };
    },
    run() {
      const x = q;
      q = [];
      for (const cb of x) cb();
    },
  };
}

function setup(backlog: string | undefined) {
  const term = fakeTerm();
  const f = frames();
  const sent: string[] = [];
  let live: ((t: string) => void) | undefined;
  const io = connectTermIO({
    term,
    schedule: f.schedule,
    subscribe: (cb) => {
      live = cb;
      if (backlog !== undefined) cb(backlog); // the bus hands the backlog synchronously, then live chunks
      return () => {
        live = undefined;
      };
    },
    sendInput: (d) => sent.push(d),
    isLive: () => true,
  });
  return { term, f, sent, io, push: (t: string) => live?.(t) };
}

describe('terminal I/O: backlog replay never answers terminal queries', () => {
  it('a query inside the backlog (minimize + restore) produces no input to the shell', () => {
    const { term, f, sent } = setup('prompt> \x1b[6n old output');
    f.run();
    expect(term.written.join('')).toContain('\x1b[6n');
    term.finish();
    expect(sent).toEqual([]);
  });

  it('input typed while the backlog is still being parsed is dropped; after it, typing goes through', () => {
    const { term, f, sent } = setup('x'.repeat(10));
    f.run();
    term.type('a');
    expect(sent).toEqual([]);
    term.finish();
    term.type('b');
    expect(sent).toEqual(['b']);
  });

  it('a live query (after the backlog) is answered: the program running now asked for it', () => {
    const { term, f, sent, push } = setup('old');
    f.run();
    term.finish();
    push('\x1b[6n');
    f.run();
    expect(sent).toEqual(['\x1b[12;1R']);
  });

  it('a backlog mixed in the same frame as live output stays gated until all of it was parsed', () => {
    const { term, f, sent, push } = setup('old \x1b[6n');
    push(' live');
    f.run();
    expect(term.written).toEqual(['old \x1b[6n live']);
    expect(sent).toEqual([]);
    term.finish();
    term.type('z');
    expect(sent).toEqual(['z']);
  });

  it('no backlog: input flows right away', () => {
    const { term, sent } = setup(undefined);
    term.type('q');
    expect(sent).toEqual(['q']);
  });

  it('input is dropped while acceptsInput says no (a confirmation is open), and flows again after', () => {
    const term = fakeTerm();
    const sent: string[] = [];
    let accepts = false;
    connectTermIO({ term, schedule: frames().schedule, subscribe: () => () => {}, sendInput: (d) => sent.push(d), isLive: () => true, acceptsInput: () => accepts });
    term.type('\r');
    expect(sent).toEqual([]);
    accepts = true;
    term.type('y');
    expect(sent).toEqual(['y']);
  });

  it('input is never sent for a session that is not live', () => {
    const term = fakeTerm();
    const sent: string[] = [];
    connectTermIO({ term, schedule: frames().schedule, subscribe: () => () => {}, sendInput: (d) => sent.push(d), isLive: () => false });
    term.type('q');
    expect(sent).toEqual([]);
  });

  it('dispose unsubscribes and stops input', () => {
    const { term, sent, io } = setup(undefined);
    io.dispose();
    term.type('q');
    expect(sent).toEqual([]);
  });
});

describe('write batcher: whenWritten', () => {
  it('fires once everything pushed so far was written (write callbacks done), not for later pushes', () => {
    const f = frames();
    const done: (() => void)[] = [];
    const b = createWriteBatcher({ write: (_d, cb) => done.push(cb), schedule: f.schedule, maxChunk: 4 });
    b.push('abcdef');
    let fired = 0;
    b.whenWritten(() => fired++);
    b.push('later');
    f.run(); // writes 'abcd'
    done.shift()!();
    expect(fired).toBe(0);
    f.run(); // writes 'efla'
    done.shift()!();
    expect(fired).toBe(1);
  });

  it('fires synchronously when nothing is pending; counts dropped text as settled', () => {
    const f = frames();
    const b = createWriteBatcher({ write: (_d, cb) => cb(), schedule: f.schedule, maxPending: 4 });
    let fired = 0;
    b.whenWritten(() => fired++);
    expect(fired).toBe(1);
    b.push('123456789'); // 5 units dropped at once
    b.whenWritten(() => fired++);
    f.run();
    expect(fired).toBe(2);
  });
});

describe('terminal I/O: xterm onBinary (legacy mouse reports)', () => {
  it('goes to the session behind the same gate as onData: not while replaying, not after dispose', () => {
    const t = setup('old output');
    t.term.report('\x1b[M !!');
    expect(t.sent).toEqual([]);
    t.f.run();
    t.term.finish();
    t.term.report('\x1b[M !!');
    expect(t.sent).toEqual(['\x1b[M !!']);
    t.io.dispose();
    t.term.report('\x1b[M !!');
    expect(t.sent).toHaveLength(1);
  });

  it('a report with bytes above 127 is dropped: send_keys is UTF-8 text and would deliver other bytes', () => {
    const t = setup(undefined);
    t.f.run();
    t.term.finish();
    t.term.report('\x1b[M \x90!');
    t.term.report('');
    expect(t.sent).toEqual([]);
  });
});

describe('terminal links (OSC 8 / URLs written by agents)', () => {
  it('the explicit link handler does nothing: no window.open, no confirm, no navigation', async () => {
    const { TERMINAL_LINK_HANDLER } = await import('../../src/renderer/canvas/term-io');
    const open = vi.fn();
    const confirm = vi.fn(() => true);
    vi.stubGlobal('open', open);
    vi.stubGlobal('confirm', confirm);
    vi.stubGlobal('window', { open, confirm, location: { href: 'file:///x' } });
    try {
      for (const url of ['https://evil.example/', 'file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)']) {
        expect(TERMINAL_LINK_HANDLER.activate(new Event('click') as MouseEvent, url, { start: { x: 1, y: 1 }, end: { x: 2, y: 1 } })).toBeUndefined();
      }
      expect(open).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(TERMINAL_LINK_HANDLER.allowNonHttpProtocols).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Terminal component wiring', () => {
  it('uses connectTermIO (gated input) and the do-nothing link handler', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../src/renderer/canvas/Terminal.tsx', import.meta.url), 'utf8');
    expect(src).toContain('linkHandler: TERMINAL_LINK_HANDLER');
    expect(src).toContain('connectTermIO(');
    expect(src).not.toMatch(/t\.on(Data|Binary)\(/); // no ungated input path
  });
});
