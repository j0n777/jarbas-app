import { describe, expect, it, vi } from 'vitest';
import { Bridge, type ClientLike, LONG_REQUEST_MS } from '../../src/main/bridge';
import type { MainToRenderer } from '../../src/shared/ipc';

const TOKEN_C = 'c'.repeat(43);
const TOKEN_R = 'r'.repeat(43);
const UUID = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';

function setup() {
  const emitted: MainToRenderer[] = [];
  const requests: { req: { type: string }; timeout?: number }[] = [];
  const onExternal = vi.fn();
  const client: ClientLike = {
    connect: async () => {},
    request: async (req, timeoutMs) => {
      requests.push({ req: req as { type: string }, ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}) });
      return (req as { type: string }).type === 'register_chat_export' ? { registered: 1 } : [];
    },
    close: () => {},
  };
  const bridge = new Bridge({ emit: (m) => void emitted.push(m), createClient: () => client, layout: { load: async () => ({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async () => {} }, pickFolder: async () => undefined, log: () => {}, onExternal });
  return { bridge, emitted, requests, onExternal };
}

describe('Bridge: external sessions (Plan 3S-2)', () => {
  it('chat_export_pick goes to onExternal, never to the daemon; register_chat_export never comes from the renderer', async () => {
    const t = setup();
    t.bridge.handleRenderer({ type: 'chat_export_pick' });
    expect(t.onExternal).toHaveBeenCalledWith({ type: 'chat_export_pick' });
    t.bridge.handleRenderer({ type: 'request', id: 'x', req: { type: 'register_chat_export', replace: true, conversations: [] } });
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', id: 'x', ok: false, error: 'pedido não permitido' });
    expect(t.requests).toEqual([]);
  });
  it('external_copy / external_open_chat go to onExternal, never to the daemon; a malformed one never reaches it', async () => {
    const t = setup();
    t.bridge.handleRenderer({ type: 'external_copy', target: 'claude_resume', externalId: UUID });
    t.bridge.handleRenderer({ type: 'external_open_chat', externalId: UUID });
    expect(t.onExternal.mock.calls.map((c) => c[0])).toEqual([
      { type: 'external_copy', target: 'claude_resume', externalId: UUID },
      { type: 'external_open_chat', externalId: UUID },
    ]);
    t.bridge.handleRenderer({ type: 'external_open_chat', externalId: UUID, url: 'https://evil.example' } as never);
    t.bridge.handleRenderer({ type: 'external_copy', target: 'claude_resume', externalId: 'not-a-uuid' } as never);
    expect(t.onExternal).toHaveBeenCalledTimes(2);
    expect(t.requests).toEqual([]);
  });
  it('Item 0: first_run_set goes to onFirstRun (main itself), never to the daemon; a bad action never reaches it', async () => {
    const onFirstRun = vi.fn();
    const bridge = new Bridge({ emit: () => {}, createClient: () => ({ connect: async () => {}, request: async () => [], close: () => {} }), layout: { load: async () => ({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async () => {} }, pickFolder: async () => undefined, log: () => {}, onFirstRun });
    bridge.handleRenderer({ type: 'first_run_set', action: 'skip' });
    bridge.handleRenderer({ type: 'first_run_set', action: 'reset' } as never);
    expect(onFirstRun.mock.calls.map((c) => c[0])).toEqual([{ type: 'first_run_set', action: 'skip' }]);
  });
  it('the renderer may list, import and summarize (ids only); handoff_summary gets the long wait', async () => {
    const t = setup();
    await t.bridge.attach({ port: 1, controlToken: TOKEN_C, readToken: TOKEN_R, external: false });
    t.bridge.handleRenderer({ type: 'request', id: 'a', req: { type: 'list_external_sessions', provider: 'claude' } });
    t.bridge.handleRenderer({ type: 'request', id: 'b', req: { type: 'import_session', provider: 'claude', externalId: UUID } });
    t.bridge.handleRenderer({ type: 'request', id: 'c', req: { type: 'handoff_summary', provider: 'codex', externalId: UUID } });
    t.bridge.handleRenderer({ type: 'request', id: 'd', req: { type: 'import_session', provider: 'claude', externalId: UUID, file: 'c:\\x' } });
    await new Promise((r) => setTimeout(r, 0));
    expect(t.requests.map((r) => r.req.type)).toEqual(['list_external_sessions', 'import_session', 'handoff_summary']);
    expect(t.requests[2]!.timeout).toBe(LONG_REQUEST_MS);
    expect(t.emitted.find((m) => m.type === 'response' && m.id === 'd')).toMatchObject({ ok: false, error: 'pedido não permitido' });
    expect(await t.bridge.registerChatExport(true, [{ externalId: 'c1', title: 't', startedAt: 1, updatedAt: 2, messages: 1, excerpt: 'Usuário: oi' }])).toEqual({ registered: 1 });
    expect(t.requests.at(-1)!.req).toMatchObject({ type: 'register_chat_export', replace: true });
    // external_state goes through the same credential scan as every emit
    expect(t.bridge.send({ type: 'external_state', state: { chatExport: { busy: false, conversations: 1 } } })).toBe(true);
    t.bridge.close();
  });
  it('"Outros agentes": the bridge requests pass and wait long enough for a question the daemon gives 80 s', async () => {
    const t = setup();
    await t.bridge.attach({ port: 1, controlToken: TOKEN_C, readToken: TOKEN_R, external: false });
    t.bridge.handleRenderer({ type: 'request', id: 'a', req: { type: 'hermes_ask', profile: 'trabalho', text: 'linha 1\nlinha 2', sessao: 'nova' } });
    t.bridge.handleRenderer({ type: 'request', id: 'b', req: { type: 'hermes_sessions', profile: 'trabalho' } });
    t.bridge.handleRenderer({ type: 'request', id: 'c', req: { type: 'bridge_cancel', id: 'w1' } });
    t.bridge.handleRenderer({ type: 'request', id: 'd', req: { type: 'hermes_ask', profile: '--yolo', text: 'x' } });
    await new Promise((r) => setTimeout(r, 0));
    expect(t.requests.map((r) => r.req.type)).toEqual(['hermes_ask', 'hermes_sessions', 'bridge_cancel']);
    expect(t.requests.map((r) => r.timeout)).toEqual([LONG_REQUEST_MS, LONG_REQUEST_MS, undefined]);
    t.bridge.close();
  });
});
