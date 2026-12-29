import { EventEmitter } from 'node:events';
import type { SessionInfo } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { attachSession } from '../src/attach';
import type { ControlClient } from '../src/client';

const session = { id: 'abcdef123456', title: 't', status: 'running' } as unknown as SessionInfo;

function fakes() {
  const requests: string[] = [];
  const keys: string[] = [];
  const client = {
    request: async (r: { type: string; data?: string }) => {
      requests.push(r.type);
      if (r.type === 'send_keys') keys.push(r.data!);
      if (r.type === 'health') return { lastSeq: 0 };
      if (r.type === 'replay') return { events: [], hasMore: false };
      return null;
    },
    onPush: () => () => {},
    onClose: () => () => {},
  } as unknown as ControlClient;
  const stdin = Object.assign(new EventEmitter(), { isTTY: false, resume() {}, pause() {} }) as unknown as NodeJS.ReadStream;
  return { client, stdin, requests, keys };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

describe('attachSession', () => {
  it('aborts when the signal fires', async () => {
    const { client, stdin } = fakes();
    const ac = new AbortController();
    const p = attachSession(client, session, stdin, () => {}, { signal: ac.signal });
    await tick();
    ac.abort();
    expect(await p).toBe('aborted');
    expect(stdin.listenerCount('data')).toBe(0);
    expect(stdin.listenerCount('end')).toBe(0);
  });

  it('returns immediately when already aborted', async () => {
    const { client, stdin } = fakes();
    const ac = new AbortController();
    ac.abort();
    expect(await attachSession(client, session, stdin, () => {}, { signal: ac.signal })).toBe('aborted');
  });

  it('treats stdin end as quit', async () => {
    const { client, stdin } = fakes();
    const p = attachSession(client, session, stdin, () => {});
    await tick();
    stdin.emit('end');
    expect(await p).toBe('stdin closed');
  });

  it('detaches on Ctrl+] and forwards keys before it', async () => {
    const { client, stdin, requests } = fakes();
    const p = attachSession(client, session, stdin, () => {});
    await tick();
    stdin.emit('data', Buffer.from('ls\u001d'));
    expect(await p).toBe('detached');
    expect(requests).toContain('send_keys');
  });

  it('refuses to attach to an ended session', async () => {
    const { client, stdin } = fakes();
    expect(await attachSession(client, { ...session, status: 'stopped' }, stdin, () => {})).toBe('session already stopped');
  });
});

describe('attachSession (Plan 2A final fixes)', () => {
  it('treats stdin close as quit', async () => {
    const { client, stdin } = fakes();
    const p = attachSession(client, session, stdin, () => {});
    await tick();
    stdin.emit('close');
    expect(await p).toBe('stdin closed');
    expect(stdin.listenerCount('close')).toBe(0);
  });

  it('splits large pastes into chunks of at most 10 000 characters, in order', async () => {
    const { client, stdin, keys } = fakes();
    const p = attachSession(client, session, stdin, () => {});
    await tick();
    const paste = 'a'.repeat(10_000) + 'b'.repeat(10_000) + 'c'.repeat(5);
    stdin.emit('data', Buffer.from(paste));
    stdin.emit('data', Buffer.from('\u001d'));
    await p;
    expect(keys.map((k) => k.length)).toEqual([10_000, 10_000, 5]);
    expect(keys.join('')).toBe(paste);
  });

  it('never splits a surrogate pair across chunks', async () => {
    const { client, stdin, keys } = fakes();
    const p = attachSession(client, session, stdin, () => {});
    await tick();
    const paste = 'x'.repeat(9_999) + '\u{1F600}' + 'y';
    stdin.emit('data', Buffer.from(paste));
    stdin.emit('data', Buffer.from('\u001d'));
    await p;
    expect(keys.join('')).toBe(paste);
    for (const k of keys) expect(k.length).toBeLessThanOrEqual(10_000);
    expect(keys[0]!.endsWith('x')).toBe(true);
  });
});
