import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = fs
  .readFileSync(path.resolve(__dirname, '../src/sw.js'), 'utf8')
  .replace("'__VERSION__'", '"v2"')
  .replace('= __SHELL__;', '= ["/", "/assets/a.js"];');

function load(clients: { postMessage: () => void; focus: () => void }[] = []) {
  const handlers: Record<string, (e: unknown) => void> = {};
  const deleted: string[] = [];
  const self = {
    location: { origin: 'https://pc.example.ts.net' },
    addEventListener: (type: string, fn: (e: unknown) => void) => (handlers[type] = fn),
    skipWaiting: vi.fn(),
    registration: { showNotification: vi.fn(async () => {}) },
    clients: { claim: vi.fn(), matchAll: async () => clients, openWindow: vi.fn(async () => {}) },
  };
  const caches = { keys: async () => ['jarbas-shell-v1', 'jarbas-shell-v2', 'other'], delete: async (k: string) => deleted.push(k), match: vi.fn(async () => undefined), open: vi.fn() };
  vm.runInNewContext(source, { self, caches, fetch: vi.fn(async () => 'net'), URL });
  const fire = async (type: string, event: object) => {
    let done: unknown;
    handlers[type]!({ ...event, waitUntil: (p: unknown) => (done = p) });
    await done;
  };
  const fetched = (url: string, method = 'GET', mode = 'cors') => {
    const respondWith = vi.fn();
    handlers.fetch!({ request: { url, method, mode }, respondWith });
    return respondWith.mock.calls.length > 0;
  };
  return { self, deleted, fire, fetched };
}

describe('service worker', () => {
  it('removes only its own older caches', async () => {
    const sw = load();
    await sw.fire('activate', {});
    expect(sw.deleted).toEqual(['jarbas-shell-v1']);
  });

  it('answers the shell and never /api nor other origins', () => {
    const sw = load();
    const at = (p: string) => `https://pc.example.ts.net${p}`;
    expect(sw.fetched(at('/assets/a.js'))).toBe(true);
    expect(sw.fetched(at('/'), 'GET', 'navigate')).toBe(true);
    expect(sw.fetched(at('/api/state'))).toBe(false);
    expect(sw.fetched(at('/api/events'))).toBe(false);
    expect(sw.fetched(at('/api/say'), 'POST')).toBe(false);
    expect(sw.fetched('https://elsewhere.example/assets/a.js')).toBe(false);
  });

  it.each([
    ['card', 'Um pedido espera você', 'cards'],
    ['done', 'O Jarbas terminou', 'chat'],
    ['test', 'Aviso de teste', 'now'],
  ])('shows the fixed words of %s and ignores anything else in the push', async (kind, body, tab) => {
    const sw = load();
    await sw.fire('push', { data: { json: () => ({ kind, body: 'injected', title: 'injected' }) } });
    expect(sw.self.registration.showNotification).toHaveBeenCalledWith('Jarbas', expect.objectContaining({ body, data: { tab } }));
  });

  it('still shows something for an unreadable or unknown push', async () => {
    const sw = load();
    await sw.fire('push', { data: null });
    await sw.fire('push', { data: { json: () => ({ kind: '__proto__' }) } });
    expect(sw.self.registration.showNotification.mock.calls.map((c) => (c as unknown[])[1])).toEqual([expect.objectContaining({ body: 'Abra o app' }), expect.objectContaining({ body: 'Abra o app' })]);
  });

  it('a tap opens the right tab, in the open app when there is one', async () => {
    const notification = { close: vi.fn(), data: { tab: 'cards' } };
    const closed = load();
    await closed.fire('notificationclick', { notification });
    expect(closed.self.clients.openWindow).toHaveBeenCalledWith('/?tab=cards');
    const client = { postMessage: vi.fn(), focus: vi.fn() };
    const open = load([client]);
    await open.fire('notificationclick', { notification });
    expect(client.postMessage).toHaveBeenCalledWith({ tab: 'cards' });
    expect(client.focus).toHaveBeenCalled();
  });
});
