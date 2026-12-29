import { describe, expect, it } from 'vitest';
import type { MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';
import { createPageHost } from '../../src/renderer/pages/page-host';
import { Store } from '../../src/renderer/state/store';

const FULL = ['list_sessions', 'list_projects', 'list_brain_requests', 'list_permission_cards', 'health', 'list_messages', 'list_memories', 'list_memory_proposals', 'list_tasks', 'get_autonomy', 'get_vault_settings', 'vault_status', 'list_reflections', 'list_skill_proposals', 'list_skills', 'bridge_waits'];
const reqTypes = (sent: RendererToMainInput[]) => sent.flatMap((m) => (m.type === 'request' ? [m.req.type] : []));
const cleared: MainToRenderer = { type: 'push', msg: { type: 'conversation_update', change: { kind: 'cleared' } } } as MainToRenderer;

describe('Store sync allow-list (Plan 3E: a page only re-lists what it shows)', () => {
  it('with sync, only the listed effects are sent — at startup, after a reconnect and for push-driven effects', () => {
    const sent: RendererToMainInput[] = [];
    const scheduled: (() => void)[] = [];
    const store = new Store((m) => sent.push(m), { sync: new Set(['list_sessions', 'get_autonomy'] as const), schedule: (fn) => (scheduled.push(fn), () => undefined) });
    store.handle({ type: 'conn', state: 'open' });
    expect(reqTypes(sent)).toEqual(['list_sessions', 'get_autonomy']);
    store.handle(cleared); // would ask for list_messages
    expect(reqTypes(sent)).toEqual(['list_sessions', 'get_autonomy']);
    store.handle({ type: 'conn', state: 'reconnecting' });
    store.handle({ type: 'conn', state: 'open' });
    expect(reqTypes(sent)).toEqual(['list_sessions', 'get_autonomy', 'list_sessions', 'get_autonomy']);
    expect(store.getState().syncError).toBe(false);
    expect(scheduled).toEqual([]); // nothing skipped was ever retried
  });

  it('without the option the full re-list (and the push-driven list_messages) is unchanged', () => {
    const sent: RendererToMainInput[] = [];
    const store = new Store((m) => sent.push(m));
    store.handle({ type: 'conn', state: 'open' });
    expect(reqTypes(sent)).toEqual(FULL);
    store.handle(cleared);
    expect(reqTypes(sent)).toEqual([...FULL, 'list_messages']);
  });

  it('createPageHost passes sync to its store and sends output:sync only when asked', () => {
    const sent: RendererToMainInput[] = [];
    let listener: ((m: MainToRenderer) => void) | undefined;
    const api = { send: (m: RendererToMainInput) => void sent.push(m), on: (cb: (m: MainToRenderer) => void) => ((listener = cb), () => undefined) };
    createPageHost(api, { sync: new Set(['list_sessions'] as const) });
    expect(sent).toEqual([]);
    listener!({ type: 'conn', state: 'open' });
    expect(reqTypes(sent)).toEqual(['list_sessions']);
    const sent2: RendererToMainInput[] = [];
    createPageHost({ send: (m) => void sent2.push(m), on: () => () => undefined }, { outputSync: true });
    expect(sent2).toEqual([{ type: 'output:sync' }]);
  });
});
