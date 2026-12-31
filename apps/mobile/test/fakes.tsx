import { act } from '@testing-library/react';
import { vi } from 'vitest';
import type { RemoteState } from '@jarbas/protocol';
import { createApi } from '../src/api';
import type { Deps } from '../src/deps';
import { sampleState } from '../mock/gateway';

export const NOW = 1_000_000_000;
export const state = (over: Partial<RemoteState> = {}): RemoteState => ({ ...sampleState(NOW), busy: false, ...over });

export class FakeEvents {
  closed = false;
  private listeners = new Map<string, (e: unknown) => void>();
  addEventListener = (type: string, fn: (e: Event) => void) => void this.listeners.set(type, fn as (e: unknown) => void);
  close = () => void (this.closed = true);
  emit(type: string, data?: unknown) {
    this.listeners.get(type)?.({ data: JSON.stringify(data) });
  }
}

/** A fake gateway behind the real API client: `routes[path]` answers it; `fail[path]` is an error code. */
export function fakes(initial: RemoteState = state()) {
  const server = { state: initial, down: false, fail: {} as Record<string, string>, routes: {} as Record<string, unknown> };
  const requests: { path: string; method: string; body: unknown }[] = [];
  const sources: FakeEvents[] = [];
  const fetchFake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    requests.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (server.down) throw new TypeError('down');
    const code = server.fail[path];
    if (code) return new Response(JSON.stringify({ error: code }), { status: 400 });
    const body = path === '/api/state' ? server.state : (server.routes[path] ?? {});
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const deps = {
    api: createApi(fetchFake as typeof fetch),
    webauthn: {
      register: vi.fn(async () => ({ id: 'cred' }) as never),
      authenticate: vi.fn(async ({ optionsJSON }: { optionsJSON: { challenge: string } }) => ({ id: 'cred', signed: optionsJSON.challenge }) as never),
    },
    events: vi.fn(() => {
      const s = new FakeEvents();
      sources.push(s);
      return s;
    }),
    now: () => NOW,
  } satisfies Deps;
  return { deps, server, requests, posts: (path: string) => requests.filter((r) => r.path === path), source: () => sources.at(-1)!, sources };
}

export const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
