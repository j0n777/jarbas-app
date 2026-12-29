import { describe, expect, it } from 'vitest';
import type { MainToRenderer } from '../../src/shared/ipc';
import { MAX_OUTPUT_UNITS, OutputBus } from '../../src/renderer/state/output';
import { initialState, reduce, reduceWithEffects } from '../../src/renderer/state/reducers';
import { selectAskingCount, selectIsReconnecting, selectPendingApprovals, selectWorkerSessions } from '../../src/renderer/state/selectors';
import { Store } from '../../src/renderer/state/store';
import { MAX_CONVERSATION, type UiAction, type UiState } from '../../src/renderer/state/types';

const session = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  nodeId: 'n',
  role: 'worker' as const,
  status: 'running' as const,
  createdAt: 1,
  updatedAt: 1,
  kind: 'pty' as const,
  preset: 'shell',
  projectRoot: 'C:\\p',
  title: 'T',
  ...over,
});
const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg } as MainToRenderer);
const ev = (seq: number, event: unknown, sessionId = 's1'): MainToRenderer => push({ type: 'event', stored: { seq, sessionId, ts: 1000 + seq, event } });
const run = (msgs: MainToRenderer[], from: UiState = initialState) => msgs.reduce(reduce, from);
const at = (t: number, action: UiAction): UiAction => ({ type: 'ui:at', at: t, action });

describe('reduce', () => {
  it('session_update adds and updates sessions and sets askingUser', () => {
    let s = run([push({ type: 'session_update', session: session() })]);
    expect(s.sessions.s1?.askingUser).toBe(false);
    s = reduce(s, push({ type: 'session_update', session: session({ status: 'waiting_user' }) }));
    expect(s.sessions.s1?.askingUser).toBe(true);
    expect(selectAskingCount(s)).toBe(1);
  });

  it('brain sessions are not worker windows', () => {
    const s = run([push({ type: 'session_update', session: session({ id: 'b', role: 'brain' }) }), push({ type: 'session_update', session: session() })]);
    expect(selectWorkerSessions(s).map((x) => x.id)).toEqual(['s1']);
  });

  it('conn transitions and reconnection detection', () => {
    let r = reduceWithEffects(initialState, { type: 'conn', state: 'connecting' });
    expect(r.effects).toEqual([]);
    r = reduceWithEffects(r.state, { type: 'conn', state: 'open' });
    expect(r.effects.map((e) => e.type)).toEqual(['list_sessions', 'list_projects', 'list_brain_requests', 'list_permission_cards', 'health', 'list_messages', 'list_memories', 'list_memory_proposals', 'list_tasks', 'get_autonomy', 'get_vault_settings', 'vault_status', 'list_reflections', 'list_skill_proposals', 'list_skills', 'bridge_waits']);
    r = reduceWithEffects(r.state, { type: 'conn', state: 'reconnecting' });
    expect(selectIsReconnecting(r.state)).toBe(true);
    expect(r.effects).toEqual([]);
    r = reduceWithEffects(r.state, { type: 'conn', state: 'open' });
    expect(r.effects).toHaveLength(16);
    expect(selectIsReconnecting(r.state)).toBe(false);
    // open -> open (duplicate) triggers nothing
    expect(reduceWithEffects(r.state, { type: 'conn', state: 'open' }).effects).toEqual([]);
  });

  it('permission_request/resolved derive and clear claudeAsks', () => {
    let s = run([push({ type: 'session_update', session: session() }), ev(1, { type: 'permission_request', request: { id: 'p1', tool: 'Bash', input: {}, summary: 'x' } })]);
    expect(s.claudeAsks).toEqual([{ requestId: 'p1', sessionId: 's1', tool: 'Bash', at: 1001 }]);
    s = reduce(s, ev(2, { type: 'permission_resolved', requestId: 'p1', decision: { behavior: 'allow' }, decidedBy: 'user' }));
    expect(s.claudeAsks).toEqual([]);
  });

  it('claudeAsks are dropped when the session ends', () => {
    let s = run([push({ type: 'session_update', session: session() }), ev(1, { type: 'permission_request', request: { id: 'p1', tool: 'Bash', input: {}, summary: 'x' } })]);
    s = reduce(s, push({ type: 'session_update', session: session({ status: 'stopped' }) }));
    expect(s.claudeAsks).toEqual([]);
  });

  it('ignores duplicate/stale seq per session', () => {
    const req = { type: 'permission_request', request: { id: 'p1', tool: 'Bash', input: {}, summary: 'x' } };
    const s1 = run([ev(5, req)]);
    const s2 = reduce(s1, ev(5, { type: 'permission_request', request: { id: 'p2', tool: 'Bash', input: {}, summary: 'x' } }));
    expect(s2).toBe(s1);
    const s3 = reduce(s1, ev(4, { type: 'permission_request', request: { id: 'p3', tool: 'Bash', input: {}, summary: 'x' } }));
    expect(s3).toBe(s1);
    expect(reduce(s1, ev(6, { type: 'status', status: 'done' })).claudeAsks).toEqual([]);
  });

  it('output events never change state', () => {
    const s = run([push({ type: 'session_update', session: session() })]);
    expect(reduce(s, ev(1, { type: 'output', stream: 'stdout', text: 'abc' }))).toBe(s);
  });

  it('brain_message silent (the silence marker answering a spoken turn) shows nothing: no bubble, no caption', () => {
    const before = run([push({ type: 'brain_message', text: 'antes', final: true })]);
    const after = reduce(before, push({ type: 'brain_message', text: '', final: true, silent: true }));
    expect(after).toBe(before);
  });

  it('brain_message streamed (a sentence sent ahead for the voice) shows nothing: the whole block follows and is shown once', () => {
    const before = run([push({ type: 'brain_message', text: 'antes', final: true })]);
    const after = reduce(before, push({ type: 'brain_message', text: 'Uma frase.', final: false, streamed: true }));
    expect(after).toBe(before);
    const whole = reduce(after, push({ type: 'brain_message', text: 'Uma frase. Outra.', final: true, spoken: 10 }));
    expect(whole.conversation.filter((i) => i.text === 'Uma frase. Outra.')).toHaveLength(1);
    expect(whole.conversation.some((i) => i.text === 'Uma frase.')).toBe(false);
  });

  it('brain_message: blocks are partial Jarbas bubbles (never tool notes), final is the answer; caption tracks last user/jarbas', () => {
    let s = reduce(initialState, { type: 'ui:user_say', text: 'oi', at: 1 });
    expect(s.caption.user).toBe('oi');
    s = reduce(s, at(5, push({ type: 'brain_message', text: 'bloco 1', final: false })));
    expect(s.caption.jarbas).toBeUndefined();
    s = reduce(s, at(6, push({ type: 'brain_message', text: 'resposta', final: true })));
    expect(s.conversation.map((i) => i.at)).toEqual([1, 5, 6]);
    expect(s.conversation.map((i) => i.kind)).toEqual(['user', 'jarbas', 'jarbas']);
    expect(s.conversation.map((i) => (i.kind === 'jarbas' ? !!i.partial : null))).toEqual([null, true, false]);
    expect(s.caption).toEqual({ user: 'oi', jarbas: 'resposta', last: 'jarbas', status: 'idle' });
    s = reduce(s, push({ type: 'brain_status', status: 'thinking' }));
    expect(s.caption.status).toBe('thinking');
  });

  it('conversation is capped at 200 items and ids stay unique', () => {
    let s = initialState;
    for (let i = 0; i < MAX_CONVERSATION + 50; i++) s = reduce(s, push({ type: 'brain_message', text: `m${i}`, final: true }));
    expect(s.conversation).toHaveLength(MAX_CONVERSATION);
    expect(s.conversation[0]?.text).toBe('m50');
    expect(new Set(s.conversation.map((i) => i.id)).size).toBe(MAX_CONVERSATION);
  });

  it('brain requests: added once, resolved removed, expired filtered by selector', () => {
    const request = { id: 'r1', action: 'stop_session', sessionId: 's1', summary: 'parar', createdAt: 1, expiresAt: 100 };
    let s = run([push({ type: 'brain_request', request }), push({ type: 'brain_request', request })]);
    expect(s.approvals).toHaveLength(1);
    expect(selectPendingApprovals(s, 50)).toHaveLength(1);
    expect(selectPendingApprovals(s, 100)).toHaveLength(0);
    s = reduce(s, push({ type: 'brain_request_resolved', requestId: 'r1', approved: true, by: 'user' }));
    expect(s.approvals).toEqual([]);
  });

  it('loaded lists replace state (re-list after reconnection)', () => {
    let s = run([push({ type: 'session_update', session: session({ id: 'old' }) })]);
    s = reduce(s, { type: 'ui:sessions_loaded', sessions: [session()] });
    expect(Object.keys(s.sessions)).toEqual(['s1']);
    s = reduce(s, { type: 'ui:brain_requests_loaded', requests: [] });
    expect(s.approvals).toEqual([]);
  });

  it('brain requests that arrive by re-list are sanitized like the pushed ones', () => {
    const evil = 'ev\u001b[2Jil\u202e';
    const s = reduce(initialState, {
      type: 'ui:brain_requests_loaded',
      requests: [
        {
          id: 'r', action: 'send_to_session', sessionId: 's', summary: `${evil}\tx`, body: `${evil}\ty`, objetivo: `${evil}\nfim`, createdAt: 1, expiresAt: 2,
          risk: { kind: 'destructive', reasons: [evil], does: evil, may: evil },
        },
      ],
    });
    expect(s.approvals[0]).toMatchObject({ summary: 'evil⇥x', body: 'evil⇥y', objetivo: 'evil fim', risk: { reasons: ['evil'], does: 'evil', may: 'evil' } });
  });

  it('sanitizes agent and brain text on entry', () => {
    const evil = '\u001b[31mred\u001b[0m ‮evil‬ <script>alert(1)</script>\nforged [Aprovar]\u0007​';
    const clean = 'red evil <script>alert(1)</script> forged [Aprovar]';
    const s = run([
      push({ type: 'session_update', session: session({ title: evil, projectRoot: evil, preset: 'shell' }) }),
      push({ type: 'brain_request', request: { id: 'r', action: 'spawn_session', summary: evil, createdAt: 1, expiresAt: 2 } }),
      push({ type: 'brain_message', text: evil, final: true }),
      ev(1, { type: 'permission_request', request: { id: 'p', tool: evil, input: {}, summary: '' } }),
      ev(2, { type: 'error', message: evil }),
    ]);
    const l = reduce(s, { type: 'ui:projects_loaded', projects: [{ root: 'r', displayRoot: evil, realRoot: 'r', name: evil, createdAt: 1 }] });
    const bad = /[\u001b‪-‮⁦-⁩\u0007​]/;
    const noNl = [s.sessions, s.caption, s.claudeAsks, l.projects];
    expect(JSON.stringify(s.approvals).match(bad)).toBeNull();
    expect(JSON.stringify(noNl).match(bad)).toBeNull();
    expect(JSON.stringify(noNl)).not.toContain('\n');
    expect(s.conversation[0]?.text.match(bad)).toBeNull();
    expect(s.sessions.s1?.title).toBe(clean);
    expect(s.sessions.s1?.projectRoot).toBe(clean);
    expect(s.sessions.s1?.lastError).toBe(clean);
    // the approval text is shown exactly, line by line: newlines stay, everything else is cleaned
    expect(s.approvals[0]?.summary).toBe('red evil <script>alert(1)</script>\nforged [Aprovar]');
    expect(s.claudeAsks[0]?.tool).toBe(clean);
    expect(s.caption.jarbas).toBe(clean);
    expect(l.projects[0]?.name).toBe(clean);
    expect(l.projects[0]?.displayRoot).toBe(clean);
    expect(s.conversation[0]?.text).toBe('red evil <script>alert(1)</script>\nforged [Aprovar]');
  });

  it('unknown push types leave the state untouched', () => {
    const s = run([push({ type: 'session_update', session: session() })]);
    expect(reduce(s, push({ type: 'hello', nodeId: 'n', protocolVersion: 4, capability: 'control' }))).toBe(s);
    expect(reduce(s, { type: 'pairing', state: 'needed' })).toBe(s);
  });

  it('lastSeq tracking is bounded and evicts the least recently used session', () => {
    let s = initialState;
    for (let i = 0; i < 2001; i++) s = reduce(s, ev(1, { type: 'done' }, `sess-${i}`));
    expect(Object.keys(s.lastSeq)).toHaveLength(2000);
    expect(s.lastSeq['sess-0']).toBeUndefined();
    s = reduce(s, ev(2, { type: 'done' }, 'sess-1')); // touch sess-1: now most recent
    s = reduce(s, ev(1, { type: 'done' }, 'sess-new'));
    expect(s.lastSeq['sess-1']).toBe(2);
    expect(s.lastSeq['sess-2']).toBeUndefined();
  });
});

describe('OutputBus', () => {
  it('backlog first, then live; dedupes by seq', () => {
    const bus = new OutputBus();
    bus.publish('s', 1, 'a');
    bus.publish('s', 2, 'b');
    const got: string[] = [];
    const off = bus.subscribe('s', (t) => got.push(t));
    expect(got).toEqual(['ab']);
    expect(bus.publish('s', 2, 'dup')).toBe(false);
    expect(bus.publish('s', 1, 'old')).toBe(false);
    bus.publish('s', 3, 'c');
    expect(got).toEqual(['ab', 'c']);
    off();
    bus.publish('s', 4, 'd');
    expect(got).toEqual(['ab', 'c']);
    const late: string[] = [];
    bus.subscribe('s', (t) => late.push(t));
    expect(late).toEqual(['abcd']);
  });

  it('sessions are isolated', () => {
    const bus = new OutputBus();
    bus.publish('a', 1, 'x');
    const got: string[] = [];
    bus.subscribe('b', (t) => got.push(t));
    expect(got).toEqual([]);
  });

  it('keeps at most 2 Mi units, dropping the oldest text, keeping raw bytes', () => {
    const bus = new OutputBus();
    const chunk = '\u001b[31m' + 'x'.repeat(1024 * 1024 - 5);
    for (let i = 1; i <= 5; i++) bus.publish('s', i, chunk);
    expect(bus.bufferedUnits('s')).toBe(MAX_OUTPUT_UNITS);
    let backlog = '';
    bus.subscribe('s', (t) => (backlog += t));
    expect(backlog.length).toBe(MAX_OUTPUT_UNITS);
    expect(backlog.endsWith('x')).toBe(true);
  });

  it('a single chunk larger than the limit is trimmed from its start', () => {
    const bus = new OutputBus(10);
    bus.publish('s', 1, '0123456789ABCDEF');
    let got = '';
    bus.subscribe('s', (t) => (got += t));
    expect(got).toBe('6789ABCDEF');
  });

  it('a throwing listener does not break others', () => {
    const bus = new OutputBus();
    const got: string[] = [];
    bus.subscribe('s', () => {
      throw new Error('boom');
    });
    bus.subscribe('s', (t) => got.push(t));
    bus.publish('s', 1, 'a');
    expect(got).toEqual(['a']);
  });
});

describe('Store', () => {
  it('routes output to the bus (not state), throttles ticks and re-lists on every open', () => {
    const sent: unknown[] = [];
    let now = 10_000;
    const store = new Store((m) => sent.push(m), { now: () => now });
    store.handle({ type: 'conn', state: 'open' });
    expect(sent.map((m) => (m as { req: { type: string } }).req.type)).toEqual(['list_sessions', 'list_projects', 'list_brain_requests', 'list_permission_cards', 'health', 'list_messages', 'list_memories', 'list_memory_proposals', 'list_tasks', 'get_autonomy', 'get_vault_settings', 'vault_status', 'list_reflections', 'list_skill_proposals', 'list_skills', 'bridge_waits']);
    const ids = sent.map((m) => (m as { id: string }).id);
    store.handle({ type: 'response', id: ids[0] as string, ok: true, result: [session()] });
    store.handle({ type: 'response', id: ids[2] as string, ok: true, result: [{ id: 'r', action: 'spawn_session', summary: 's', createdAt: 1, expiresAt: 2 }] });
    store.handle({ type: 'response', id: ids[1] as string, ok: true, result: [] });
    store.handle({ type: 'response', id: ids[3] as string, ok: true, result: { uptimeMs: 1, activeSessions: 0, lastSeq: 0, protocolVersion: 4 } });
    expect(Object.keys(store.getState().sessions)).toEqual(['s1']);
    expect(store.getState().approvals).toHaveLength(1);
    expect(store.getState().projects).toEqual([]);

    let notified = 0;
    store.subscribe(() => notified++);
    const out: string[] = [];
    store.subscribeOutput('s1', (t) => out.push(t));
    store.handle(ev(1, { type: 'output', stream: 'stdout', text: 'hello' }));
    store.handle(ev(1, { type: 'output', stream: 'stdout', text: 'hello' }));
    store.handle(ev(2, { type: 'output', stream: 'stdout', text: ' world' }));
    expect(out).toEqual(['hello', ' world']);
    expect(notified).toBe(1); // one throttled tick, not one per chunk
    expect(store.getState().sessions.s1?.lastOutputAt).toBe(10_000);
    now += 1500;
    store.handle(ev(3, { type: 'output', stream: 'stdout', text: '!' }));
    expect(notified).toBe(2);

    store.handle({ type: 'conn', state: 'reconnecting' });
    sent.length = 0;
    store.handle({ type: 'conn', state: 'open' });
    expect(sent).toHaveLength(16);
  });

  it('ignores responses it did not ask for', () => {
    const store = new Store(() => undefined);
    store.handle({ type: 'conn', state: 'open' });
    store.handle({ type: 'response', id: 'other', ok: true, result: [session()] });
    expect(store.getState().sessions).toEqual({});
  });
});

describe('listed flag (canvas prunes windows only after a real session list)', () => {
  it('starts false and becomes true on the first sessions_loaded', () => {
    expect(initialState.listed).toBe(false);
    const s = reduce(initialState, push({ type: 'session_update', session: session() }));
    expect(s.listed).toBe(false);
    expect(reduce(s, { type: 'ui:sessions_loaded', sessions: [] }).listed).toBe(true);
  });
});

describe('output snapshot (renderer reload)', () => {
  it('seed fills an empty buffer and sets the seq, so replayed chunks are dropped', () => {
    const bus = new OutputBus();
    bus.seed('s', 10, 'history');
    const got: string[] = [];
    bus.subscribe('s', (t) => got.push(t));
    expect(bus.publish('s', 9, 'old')).toBe(false);
    expect(bus.publish('s', 11, '+new')).toBe(true);
    expect(got).toEqual(['history', '+new']);
  });

  it('seed replaces what arrived since load when it is at least as new (snapshot is a superset)', () => {
    const bus = new OutputBus();
    bus.publish('s', 8, 'lo');
    bus.seed('s', 8, 'hello');
    const got: string[] = [];
    bus.subscribe('s', (t) => got.push(t));
    expect(got).toEqual(['hello']);
  });

  it('an older snapshot is ignored', () => {
    const bus = new OutputBus();
    bus.publish('s', 8, 'new');
    bus.seed('s', 5, 'stale');
    const got: string[] = [];
    bus.subscribe('s', (t) => got.push(t));
    expect(got).toEqual(['new']);
  });

  it('the Store routes output:snapshot to the bus, not to the reducer', () => {
    const store = new Store(() => {});
    const before = store.getState();
    store.handle({ type: 'output:snapshot', sessionId: 's', seq: 3, text: 'abc' });
    expect(store.getState()).toBe(before);
    expect(store.output.bufferedUnits('s')).toBe(3);
  });
});

describe('paired_client alert', () => {
  it('a paired_client push raises the alert; dismissing clears it; a later one raises it again', () => {
    let s = reduce(initialState, { type: 'push', msg: { type: 'paired_client', at: 123 } });
    expect(s.pairedAlert).toBe(123);
    s = reduce(s, { type: 'ui:dismiss_paired_alert' });
    expect(s.pairedAlert).toBeUndefined();
    s = reduce(s, { type: 'push', msg: { type: 'paired_client', at: 456 } });
    expect(s.pairedAlert).toBe(456);
  });
});
