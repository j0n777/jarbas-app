import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionEvent, SessionInfo, SessionSpec, StoredEvent } from '@jarbas/protocol';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  type AdapterFactory,
  AuditLog,
  EventLog,
  RulesRepo,
  type SessionAdapter,
  SessionManager,
  type SessionManagerDeps,
  SessionRepo,
  Store,
} from '../src/index';
import { FakeAdapterFactory, type FakeAdapterOptions } from '../src/testing/index';

/** Sessions require an existing absolute project directory. */
const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-sm-project-'));
afterAll(() => fs.rmSync(PROJECT, { recursive: true, force: true }));
const spec = (projectRoot = PROJECT): SessionSpec => ({ kind: 'pty', preset: 'shell', projectRoot, title: 'Test' });

function setup(
  opts: {
    factory?: FakeAdapterOptions;
    store?: Store;
    protectedPaths?: string[];
    transaction?: <T>(fn: () => T) => T;
    autonomy?: (projectRoot: string) => import('@jarbas/protocol').AutonomyLevel;
    askUser?: SessionManagerDeps['askUser'];
  } = {},
) {
  let clock = 1_000;
  let n = 0;
  const store = opts.store ?? Store.open(':memory:');
  const sessions = new SessionRepo(store);
  const events = new EventLog(store, () => clock);
  const audit = new AuditLog(store, () => clock);
  const rules = new RulesRepo(store);
  const factory = new FakeAdapterFactory(opts.factory);
  const manager = new SessionManager({
    nodeId: 'local', sessions, events, audit, rules,
    factories: { pty: factory, claude: factory },
    stallMs: 60_000,
    now: () => clock,
    newId: () => `s${++n}`,
    ...(opts.protectedPaths ? { protectedPaths: opts.protectedPaths } : {}),
    ...(opts.transaction ? { transaction: opts.transaction } : {}),
    ...(opts.autonomy ? { autonomy: opts.autonomy } : {}),
    ...(opts.askUser ? { askUser: opts.askUser } : {}),
  });
  return { store, sessions, events, audit, rules, factory, manager, tick: (ms: number) => { clock += ms; } };
}

const types = (evs: StoredEvent[]) => evs.map((e) => e.event.type);

describe('SessionManager lifecycle', () => {
  it('spawns a session, marks it running and audits it', async () => {
    const { manager, events, audit, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect(info.status).toBe('running');
    expect(info.role).toBe('worker');
    expect(factory.last().started).toBe(true);
    expect(types(events.forSession(info.id))).toContain('status');
    expect(audit.list().map((a) => a.action)).toContain('spawn_session');
  });

  it('persists events before broadcasting them', async () => {
    const { manager, events } = setup();
    const seenPersisted: boolean[] = [];
    manager.onEvent((stored) => seenPersisted.push(events.since(stored.seq - 1, 1)[0]?.seq === stored.seq));
    await manager.spawn(spec(), { actor: 'user' });
    expect(seenPersisted.length).toBeGreaterThan(0);
    expect(seenPersisted.every(Boolean)).toBe(true);
  });

  it('isolates a failing start from other sessions', async () => {
    const { manager, factory } = setup();
    factory.nextOptions = { failStart: true };
    const bad = await manager.spawn(spec(), { actor: 'user' });
    const good = await manager.spawn(spec(), { actor: 'user' });
    expect(bad.status).toBe('error');
    expect(good.status).toBe('running');
  });

  it('turns an invalid adapter event into a session error without crashing', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'bogus' } as never);
    expect(manager.get(info.id)?.status).toBe('error');
    const other = await manager.spawn(spec(), { actor: 'user' });
    expect(other.status).toBe('running');
  });

  it('survives a throwing listener', async () => {
    const { manager, events } = setup();
    manager.onEvent(() => { throw new Error('listener bug'); });
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect(events.forSession(info.id).length).toBeGreaterThan(0);
  });

  it('records user input and forwards it', async () => {
    const { manager, factory, events } = setup({ factory: { echo: true } });
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.send(info.id, 'hello', 'user');
    expect(factory.last().sent).toEqual(['hello']);
    const outputs = events.forSession(info.id).flatMap((e) => (e.event.type === 'output' ? [e.event.text] : []));
    expect(outputs).toEqual(['hello', 'echo: hello']);
  });

  it('marks done sessions terminal and rejects further input', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'done', summary: 'ok' });
    expect(manager.get(info.id)?.status).toBe('done');
    await expect(manager.send(info.id, 'x', 'user')).rejects.toThrow(/not active/);
  });

  it('stops a session', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.stop(info.id, 'bye', 'user');
    expect(factory.last().stoppedWith).toBe('bye');
    expect(manager.get(info.id)?.status).toBe('stopped');
  });
});

describe('SessionManager permissions', () => {
  it('auto-allows by deterministic rule', async () => {
    const { manager, factory, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({
      type: 'permission_request',
      request: { id: 'p1', tool: 'Read', input: { file_path: path.join(PROJECT, 'a.ts') }, summary: 'read a.ts' },
    });
    await Promise.resolve();
    expect(factory.last().permissionResponses).toEqual([{ requestId: 'p1', decision: { behavior: 'allow' } }]);
    const resolved = events.forSession(info.id).find((e) => e.event.type === 'permission_resolved');
    expect(resolved?.event).toMatchObject({ decidedBy: 'rule', rule: 'read-inside-project' });
    expect(manager.get(info.id)?.status).toBe('running');
  });

  it('escalates risky requests to the user and resumes after the answer', async () => {
    const { manager, factory, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({
      type: 'permission_request',
      request: { id: 'p2', tool: 'Bash', input: { command: 'rm -rf /' }, summary: 'delete everything' },
    });
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    expect(factory.last().permissionResponses).toEqual([]);
    await manager.respondPermission(info.id, 'p2', { behavior: 'deny' }, 'user');
    expect(factory.last().permissionResponses).toEqual([{ requestId: 'p2', decision: { behavior: 'deny' } }]);
    expect(manager.get(info.id)?.status).toBe('running');
    expect(audit.list().map((a) => a.action)).toEqual(expect.arrayContaining(['permission_ask', 'permission_deny']));
  });

  it('rejects answers to unknown requests', async () => {
    const { manager } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await expect(manager.respondPermission(info.id, 'nope', { behavior: 'allow' }, 'user')).rejects.toThrow(/no pending/);
  });

  it('in "autônomo total" the adapter path allows a safe Bash and audits the rule and the verdict', async () => {
    const { manager, factory, audit } = setup({ autonomy: () => 'autonomo_total' });
    await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'permission_request', request: { id: 'p4', tool: 'Bash', input: { command: 'git status' }, summary: '' } });
    await Promise.resolve();
    expect(factory.last().permissionResponses).toEqual([{ requestId: 'p4', decision: { behavior: 'allow' } }]);
    const allow = audit.list().find((a) => a.action === 'permission_allow');
    expect(JSON.parse(allow?.detail ?? '{}')).toMatchObject({ rule: 'autonomy:autonomo_total', classifier: 'safe', tool: 'Bash' });
  });

  it('in "autônomo total" the adapter path asks for an unreadable Bash and audits the verdict', async () => {
    const { manager, factory, audit } = setup({ autonomy: () => 'autonomo_total' });
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'permission_request', request: { id: 'p5', tool: 'Bash', input: { command: 'echo $(id)' }, summary: '' } });
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    const asked = audit.list().find((a) => a.action === 'permission_ask');
    expect(JSON.parse(asked?.detail ?? '{}')).toMatchObject({ classifier: 'unparseable', tool: 'Bash' });
  });

  it('uses per-project allowlist from the rules repo', async () => {
    const { manager, factory, rules } = setup();
    rules.set(PROJECT, { allowCommands: ['pnpm test'] });
    await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'permission_request', request: { id: 'p3', tool: 'Bash', input: { command: 'pnpm test' }, summary: '' } });
    await Promise.resolve();
    expect(factory.last().permissionResponses[0]?.decision.behavior).toBe('allow');
  });
});

describe('SessionManager resilience', () => {
  it('flags a session stalled only while a turn is active, and recovers on activity', async () => {
    const { manager, factory, tick } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.send(info.id, 'faça x', 'user'); // a turn is in flight
    tick(61_000);
    manager.checkStalled();
    expect(manager.get(info.id)?.status).toBe('stalled');
    factory.last().emit({ type: 'output', stream: 'stdout', text: 'alive' });
    expect(manager.get(info.id)?.status).toBe('running');
  });

  it('a session idle at its prompt is never stalled, however long it sits; a stalled one goes back to running once its turn is over', async () => {
    const { manager, tick } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    manager.hookStop(info.id, { hook_event_name: 'Stop' }); // turn over: idle at the prompt
    for (let i = 0; i < 5; i++) {
      tick(61_000);
      manager.checkStalled();
      expect(manager.get(info.id)?.status).toBe('running');
    }
    // a busy session that goes quiet is stalled; when the silence rule ends its turn the status is "running" again, not stalled
    await manager.send(info.id, 'faça x', 'user');
    tick(61_000);
    manager.checkStalled();
    expect(manager.get(info.id)?.status).toBe('stalled');
    tick(40_000); // 101 s of silence: the long quiet rule ends the turn
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(true);
    expect(manager.get(info.id)?.status).toBe('running');
  });

  it('Esc (a lone \\x1b key) clears busy after a short quiet instead of the long one; other keys and arrow sequences do not', async () => {
    const { manager, factory, tick } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.send(info.id, 'faça x', 'user');
    await manager.sendKeys(info.id, '\x1b[A', 'user'); // an arrow key is not an interrupt
    tick(6_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(false);
    await manager.sendKeys(info.id, '\x1b', 'user');
    tick(3_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(false); // not quiet for 5 s yet
    factory.last().emit({ type: 'output', stream: 'stdout', text: 'Interrupted' }); // output restarts the quiet
    tick(4_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(false);
    tick(1_500);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(true); // 5.5 s after the last output, far below the 90 s rule
    // a new input ends the interrupt: back to the long rule
    await manager.send(info.id, 'faça y', 'user');
    tick(10_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(false);
  });

  it('refuses to open a session whose program is missing: a clear message, no row, no adapter, an audit row', async () => {
    const { manager, factory, sessions, audit } = setup();
    factory.missing.add('codex');
    await expect(manager.spawn({ ...spec(), preset: 'codex' }, { actor: 'brain' })).rejects.toThrow('o programa "codex" não está instalado neste computador');
    expect(sessions.list()).toEqual([]);
    expect(factory.created).toEqual([]);
    expect(audit.list().find((a) => a.action === 'spawn_refused')).toMatchObject({ actor: 'brain' });
    // another preset is unaffected
    expect((await manager.spawn(spec(), { actor: 'user' })).status).toBe('running');
  });

  it('resumes resumable sessions after a restart', async () => {
    const store = Store.open(':memory:');
    const first = setup({ store });
    const info = await first.manager.spawn(spec(), { actor: 'user' });
    await first.manager.shutdown();
    expect(first.manager.get(info.id)?.status).toBe('running');

    const second = setup({ store });
    await second.manager.rehydrate();
    expect(second.factory.last().resumedWith).toBe(`fake-state-${info.id}`);
    expect(second.manager.get(info.id)?.status).toBe('running');
  });

  it('stops non-resumable sessions after a restart, keeping their log', async () => {
    const store = Store.open(':memory:');
    const first = setup({ store, factory: { resumable: false } });
    const info = await first.manager.spawn(spec(), { actor: 'user' });
    await first.manager.shutdown();

    const second = setup({ store, factory: { resumable: false } });
    await second.manager.rehydrate();
    expect(second.manager.get(info.id)?.status).toBe('stopped');
    const err = second.events.forSession(info.id).find((e) => e.event.type === 'error');
    expect(err?.event).toMatchObject({ code: 'not_resumable', message: 'o terminal fechou quando o Jarbas reiniciou — abrir de novo nesta pasta?' });
    expect(second.audit.list().some((a) => a.action === 'session_lost_on_restart')).toBe(true);
    expect(second.manager.lostOnRestart(info.id)).toBe(true);
    expect(second.manager.lostOnRestart('missing')).toBe(false);
  });

  it('a session that was resumed or stopped by the user is not "lost on restart"', async () => {
    const { manager } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect(manager.lostOnRestart(info.id)).toBe(false);
    await manager.stop(info.id, 'bye', 'user');
    expect(manager.lostOnRestart(info.id)).toBe(false);
  });

  it('live sessions come back from a restart idle, not busy until the silence clears', async () => {
    const store = Store.open(':memory:');
    const first = setup({ store });
    const info = await first.manager.spawn(spec(), { actor: 'user' });
    await first.manager.send(info.id, 'faça x', 'user'); // a turn was running when the daemon went down
    await first.manager.shutdown();
    const second = setup({ store });
    await second.manager.rehydrate();
    expect(second.manager.get(info.id)?.status).toBe('running');
    expect(second.manager.isIdle(info.id)).toBe(true);
    // input or a hook starts a turn again
    await second.manager.send(info.id, 'e agora', 'user');
    expect(second.manager.isIdle(info.id)).toBe(false);
  });
});

describe('SessionManager containment (fix round 1)', () => {
  it('stops the adapter when an invalid event fails the session', async () => {
    const { manager, factory } = setup();
    await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'bogus' } as never);
    expect(factory.last().stoppedWith).not.toBeNull();
  });

  it('stops the adapter when start() fails', async () => {
    const { manager, factory } = setup();
    factory.nextOptions = { failStart: true };
    await manager.spawn(spec(), { actor: 'user' });
    expect(factory.last().stoppedWith).not.toBeNull();
  });

  it('fails and stops the session when a rule-allow response rejects', async () => {
    const { manager, factory } = setup({ factory: { failRespond: true } });
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({
      type: 'permission_request',
      request: { id: 'p1', tool: 'Read', input: { file_path: path.join(PROJECT, 'a.ts') }, summary: '' },
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(manager.get(info.id)?.status).toBe('error');
    expect(factory.last().stoppedWith).not.toBeNull();
  });

  it('fails the session and rethrows when the user answer cannot be delivered', async () => {
    const { manager, factory } = setup({ factory: { failRespond: true } });
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({
      type: 'permission_request',
      request: { id: 'p2', tool: 'Bash', input: { command: 'rm -rf /' }, summary: '' },
    });
    await expect(manager.respondPermission(info.id, 'p2', { behavior: 'deny' }, 'user')).rejects.toThrow(/fake respond/);
    expect(manager.get(info.id)?.status).toBe('error');
    expect(factory.last().stoppedWith).not.toBeNull();
  });

  it('rejects non-user actors at runtime', async () => {
    const { manager } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await expect(manager.respondPermission(info.id, 'x', { behavior: 'allow' }, 'rule' as never)).rejects.toThrow(/only the user/);
  });

  it('never throws out of emit when persistence fails, and stays usable', async () => {
    const { manager, factory, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    const adapter = factory.last();
    const spy = vi.spyOn(events, 'append').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => adapter.emit({ type: 'output', stream: 'stdout', text: 'x' })).not.toThrow();
    spy.mockRestore();
    expect(manager.get(info.id)?.status).toBe('error');
    expect(adapter.stoppedWith).not.toBeNull();
    const other = await manager.spawn(spec(), { actor: 'user' });
    expect(other.status).toBe('running');
  });

  it('does not record events after a session is terminal', async () => {
    const { manager, factory, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'done', summary: 'ok' });
    const before = events.forSession(info.id).length;
    (manager as unknown as { fail(id: string, e: unknown): void }).fail(info.id, new Error('late'));
    expect(events.forSession(info.id).length).toBe(before);
  });

  it('recovers stalled on permission_request and keeps waiting_user despite status running', async () => {
    const { manager, factory, tick } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.send(info.id, 'faça x', 'user');
    tick(61_000);
    manager.checkStalled();
    expect(manager.get(info.id)?.status).toBe('stalled');
    factory.last().emit({ type: 'permission_request', request: { id: 'p9', tool: 'Bash', input: { command: 'rm -rf /' }, summary: '' } });
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    factory.last().emit({ type: 'status', status: 'running' });
    expect(manager.get(info.id)?.status).toBe('waiting_user');
  });

  it('refuses to spawn after shutdown', async () => {
    const { manager } = setup();
    await manager.spawn(spec(), { actor: 'user' });
    await manager.shutdown();
    await expect(manager.spawn(spec(), { actor: 'user' })).rejects.toThrow(/shut down/);
  });

  it('reports shutdown stop failures through onInternalError', async () => {
    const store = Store.open(':memory:');
    const internal: unknown[] = [];
    const bad: AdapterFactory = {
      create: (info: SessionInfo): SessionAdapter => {
        const a = new FakeAdapterFactory().create(info);
        a.stop = async () => {
          throw new Error('stop boom');
        };
        return a;
      },
    };
    const manager = new SessionManager({
      nodeId: 'local', sessions: new SessionRepo(store), events: new EventLog(store), audit: new AuditLog(store),
      rules: new RulesRepo(store), factories: { pty: bad }, onInternalError: (e) => internal.push(e),
    });
    await manager.spawn(spec(), { actor: 'user' });
    await manager.shutdown();
    expect(internal).toHaveLength(1);
  });

  it('keeps rehydrating other sessions when one factory.create throws', async () => {
    const store = Store.open(':memory:');
    const first = setup({ store });
    const a = await first.manager.spawn(spec(), { actor: 'user' });
    const b = await first.manager.spawn(spec(), { actor: 'user' });
    await first.manager.shutdown();

    const real = new FakeAdapterFactory();
    const flaky: AdapterFactory = {
      create: (info) => {
        if (info.id === a.id) throw new Error('create boom');
        return real.create(info);
      },
    };
    const manager = new SessionManager({
      nodeId: 'local', sessions: new SessionRepo(store), events: new EventLog(store), audit: new AuditLog(store),
      rules: new RulesRepo(store), factories: { pty: flaky, claude: flaky },
    });
    await manager.rehydrate();
    expect(manager.get(a.id)?.status).toBe('error');
    expect(manager.get(b.id)?.status).toBe('running');
    expect(real.last().resumedWith).toBe(`fake-state-${b.id}`);
  });

  it('stops adapters discarded for non-resumable sessions during rehydrate', async () => {
    const store = Store.open(':memory:');
    const first = setup({ store, factory: { resumable: false } });
    await first.manager.spawn(spec(), { actor: 'user' });
    await first.manager.shutdown();
    const second = setup({ store, factory: { resumable: false } });
    await second.manager.rehydrate();
    expect(second.factory.last().stoppedWith).not.toBeNull();
  });
});

describe('SessionManager fix round 2', () => {
  it('stops the adapter on adapter-initiated done', async () => {
    const { manager, factory } = setup();
    await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'done', summary: 'ok' });
    expect(factory.last().stoppedWith).not.toBeNull();
  });

  it('stops the adapter on adapter-initiated error', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'error', message: 'boom' });
    expect(manager.get(info.id)?.status).toBe('error');
    expect(factory.last().stoppedWith).not.toBeNull();
  });

  it('marks the session error when stop() throws, and rejects unknown ids without auditing', async () => {
    const { manager, factory, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().stop = async () => {
      throw new Error('stop boom');
    };
    await manager.stop(info.id, 'bye', 'user');
    expect(manager.get(info.id)?.status).toBe('error');
    const before = audit.list().length;
    await expect(manager.stop('nope', 'x', 'user')).rejects.toThrow(/not found/);
    expect(audit.list().length).toBe(before);
  });

  it('a done emitted synchronously during fail-stop cannot override error', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    const a = factory.last();
    a.stop = async () => {
      a.emit({ type: 'done', summary: 'late' });
    };
    a.emit({ type: 'bogus' } as never);
    expect(manager.get(info.id)?.status).toBe('error');
  });

  it('ignores any non-terminal status event while asks are pending', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'permission_request', request: { id: 'p5', tool: 'Bash', input: { command: 'rm -rf /' }, summary: '' } });
    factory.last().emit({ type: 'status', status: 'stalled' });
    expect(manager.get(info.id)?.status).toBe('waiting_user');
  });
});

describe('SessionManager final review: projectRoot validation and data dir protection', () => {
  const expectNothingPersisted = (ctx: ReturnType<typeof setup>) => {
    expect(ctx.manager.list()).toEqual([]);
    expect(ctx.audit.list().map((a) => a.action)).not.toContain('spawn_session');
    expect(ctx.factory.created).toHaveLength(0);
  };

  it('rejects a relative projectRoot', async () => {
    const ctx = setup();
    await expect(ctx.manager.spawn(spec(path.join('relative', 'dir')), { actor: 'user' })).rejects.toThrow(/absolute/);
    expectNothingPersisted(ctx);
  });

  it('rejects the filesystem root', async () => {
    const ctx = setup();
    await expect(ctx.manager.spawn(spec(path.parse(PROJECT).root), { actor: 'user' })).rejects.toThrow(/filesystem root/);
    expectNothingPersisted(ctx);
  });

  it('rejects a non-existent directory and a file', async () => {
    const ctx = setup();
    await expect(ctx.manager.spawn(spec(path.join(PROJECT, 'does-not-exist')), { actor: 'user' })).rejects.toThrow(/existing directory/);
    const file = path.join(PROJECT, 'a-file.txt');
    fs.writeFileSync(file, 'x');
    await expect(ctx.manager.spawn(spec(file), { actor: 'user' })).rejects.toThrow(/existing directory/);
    expectNothingPersisted(ctx);
  });

  it('rejects a home dir that contains the data dir, the data dir itself and anything inside it', async () => {
    const home = path.join(PROJECT, 'home');
    const dataDir = path.join(home, 'AppData', 'Roaming', 'Jarbas');
    fs.mkdirSync(path.join(dataDir, 'run'), { recursive: true });
    const ctx = setup({ protectedPaths: [dataDir] });
    for (const root of [home, path.join(home, 'AppData'), dataDir, path.join(dataDir, 'run')]) {
      await expect(ctx.manager.spawn(spec(root), { actor: 'user' })).rejects.toThrow(/Jarbas data/);
    }
    expectNothingPersisted(ctx);
    const proj = path.join(home, 'proj');
    fs.mkdirSync(proj);
    expect((await ctx.manager.spawn(spec(proj), { actor: 'user' })).status).toBe('running');
  });

  it('passes protectedPaths to the permission gate', async () => {
    const base = path.join(PROJECT, 'gate');
    const dataDir = path.join(base, 'data');
    const proj = path.join(base, 'proj');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(proj);
    fs.symlinkSync(dataDir, path.join(proj, 'jdata'), 'junction');
    const { manager, factory, audit } = setup({ protectedPaths: [dataDir] });
    const info = await manager.spawn(spec(proj), { actor: 'user' });
    factory.last().emit({
      type: 'permission_request',
      request: { id: 'p1', tool: 'Read', input: { file_path: path.join(proj, 'jdata', 'jarbas.db') }, summary: '' },
    });
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    // a code, not the reason: the reason names the path, and the audit never holds paths
    expect(JSON.parse(audit.list().find((a) => a.action === 'permission_ask')?.detail ?? '{}')).toMatchObject({ reason: 'ask_path' });
    expect(audit.list().find((a) => a.action === 'permission_ask')?.detail).not.toContain('jarbas.db');
  });
});

describe('SessionManager final review: user stop and forged decisions', () => {
  it.each([
    ['error', { type: 'error', message: 'killed by stop' }],
    ['done', { type: 'done', summary: 'killed by stop' }],
    ['terminal status', { type: 'status', status: 'error' }],
  ] as const)('a user stop ends as stopped even if stop() emits %s synchronously', async (_name, event) => {
    const { manager, factory, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    const a = factory.last();
    a.stop = async () => {
      a.emit(event);
    };
    await manager.stop(info.id, 'bye', 'user');
    expect(manager.get(info.id)?.status).toBe('stopped');
    const evs = events.forSession(info.id).map((e) => e.event);
    expect(evs.filter((e) => e.type === 'error' || e.type === 'done')).toEqual([]);
    expect(evs.flatMap((e) => (e.type === 'status' ? [e.status] : []))).not.toContain('error');
    expect(evs.some((e) => e.type === 'output' && e.stream === 'system')).toBe(true);
  });

  it('a user stop still records adapter output emitted while stopping', async () => {
    const { manager, factory, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    const a = factory.last();
    a.stop = async () => {
      await Promise.resolve();
      a.emit({ type: 'output', stream: 'stdout', text: 'goodbye' });
    };
    await manager.stop(info.id, 'bye', 'user');
    expect(events.forSession(info.id).some((e) => e.event.type === 'output' && e.event.text === 'goodbye')).toBe(true);
    expect(manager.get(info.id)?.status).toBe('stopped');
  });

  it('fails the session when an adapter emits permission_resolved', async () => {
    const { manager, factory, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'permission_request', request: { id: 'p1', tool: 'Bash', input: { command: 'rm -rf /' }, summary: '' } });
    factory.last().emit({ type: 'permission_resolved', requestId: 'p1', decision: { behavior: 'allow' }, decidedBy: 'user' });
    expect(manager.get(info.id)?.status).toBe('error');
    const evs = events.forSession(info.id).map((e) => e.event);
    expect(evs.some((e) => e.type === 'permission_resolved')).toBe(false);
    expect(evs.find((e) => e.type === 'error')).toMatchObject({ message: 'adapter emitted permission_resolved' });
    expect(factory.last().stoppedWith).not.toBeNull();
    expect(factory.last().permissionResponses).toEqual([]);
  });
});

describe('Plan 2A manager behaviour', () => {
  it('cancels orphaned permission requests on rehydrate', async () => {
    const store = Store.open(':memory:');
    const first = setup({ store });
    const info = await first.manager.spawn(spec(), { actor: 'user' });
    first.factory.last().emit({ type: 'permission_request', request: { id: 'p1', tool: 'Bash', input: { command: 'rm -rf x' }, summary: '' } });
    expect(first.manager.get(info.id)?.status).toBe('waiting_user');
    await first.manager.shutdown();

    const second = setup({ store });
    await second.manager.rehydrate();
    const resolved = second.events.forSession(info.id).find((e) => e.event.type === 'permission_resolved');
    expect(resolved?.event).toMatchObject({ requestId: 'p1', decidedBy: 'system', decision: { behavior: 'deny' } });
    expect(second.events.unresolvedPermissionRequests(info.id)).toEqual([]);
    expect(second.audit.list().map((a) => a.action)).toContain('permission_cancelled');
  });

  it('sends the initial prompt through the audited send path', async () => {
    const { manager, factory, audit, events } = setup();
    const info = await manager.spawn({ ...spec(), initialPrompt: 'olá' }, { actor: 'user' });
    expect(factory.last().sent).toEqual(['olá']);
    expect(audit.list().some((a) => a.action === 'send_input')).toBe(true);
    expect(events.forSession(info.id).some((e) => e.event.type === 'output' && e.event.stream === 'user')).toBe(true);
  });

  it('records send failures without failing the session', async () => {
    const { manager, events } = setup({ factory: { failSend: true } });
    const info = await manager.spawn(spec(), { actor: 'user' });
    await expect(manager.send(info.id, 'x', 'user')).rejects.toThrow();
    expect(manager.get(info.id)?.status).toBe('running');
    expect(events.forSession(info.id).some((e) => e.event.type === 'error' && e.event.code === 'send_failed')).toBe(true);
  });

  it('broadcasts status only after the transaction commits', async () => {
    const store = Store.open(':memory:');
    const ctx = setup({ store, transaction: (fn) => store.transaction(fn) });
    const seen: string[] = [];
    ctx.manager.onEvent((s) => {
      if (s.event.type === 'status') seen.push(ctx.manager.get(s.sessionId)!.status);
    });
    await ctx.manager.spawn(spec(), { actor: 'user' });
    expect(seen).toEqual(['running']); // the row was already updated when the event was broadcast
  });
});

describe('Plan 2A fix round 1', () => {
  it('records a late send failure as system output once the session is terminal', async () => {
    const { manager, factory, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().send = async () => {
      factory.last().emit({ type: 'done' });
      throw new Error('late');
    };
    await expect(manager.send(info.id, 'x', 'user')).rejects.toThrow('late');
    expect(manager.get(info.id)?.status).toBe('done');
    const evs = events.forSession(info.id).map((e) => e.event);
    expect(evs.some((e) => e.type === 'error')).toBe(false);
    expect(evs.some((e) => e.type === 'output' && e.stream === 'system' && e.text.includes('input não entregue'))).toBe(true);
  });

  it('does not fail a session whose initial prompt is rejected while stop() is in flight', async () => {
    const { manager, factory } = setup();
    let rejectSend: (e: Error) => void = () => {};
    let resolveStop: () => void = () => {};
    const orig = factory.create.bind(factory);
    factory.create = (i) => {
      const a = orig(i);
      a.send = () => new Promise<void>((_, rej) => { rejectSend = rej; });
      a.stop = () => new Promise<void>((res) => { resolveStop = res; });
      return a;
    };
    const spawned = manager.spawn({ ...spec(), initialPrompt: 'hi' }, { actor: 'user' });
    await new Promise((r) => setTimeout(r, 10));
    const id = manager.list()[0]!.id;
    const stopped = manager.stop(id, 'user stop', 'user');
    rejectSend(new Error('pty closed'));
    await spawned;
    resolveStop();
    await stopped;
    expect(manager.get(id)?.status).toBe('stopped');
  });

  it('skips the initial prompt when the manager is shutting down', async () => {
    const { manager, factory } = setup();
    let resolveStart: () => void = () => {};
    const orig = factory.create.bind(factory);
    factory.create = (i) => {
      const a = orig(i);
      a.start = () => new Promise<void>((res) => { resolveStart = res; });
      return a;
    };
    const spawned = manager.spawn({ ...spec(), initialPrompt: 'hi' }, { actor: 'user' });
    await new Promise((r) => setTimeout(r, 10));
    await manager.shutdown();
    resolveStart();
    const info = await spawned;
    expect(info.status).not.toBe('error');
    expect(factory.last().sent).toEqual([]);
  });
});

describe('Plan 2A raw keys and user audit', () => {
  it('forwards raw keys without recording output and audits only the byte count', async () => {
    const { manager, factory, audit, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    const before = events.forSession(info.id).length;
    await manager.sendKeys(info.id, 'hunter2-secret\r', 'user');
    expect(factory.last().rawSent).toEqual(['hunter2-secret\r']);
    expect(events.forSession(info.id).length).toBe(before);
    const entry = audit.list().find((a) => a.action === 'send_keys');
    expect(entry?.actor).toBe('user');
    expect(JSON.parse(entry!.detail)).toEqual({ sessionId: info.id, bytes: 15 });
    expect(audit.list().some((a) => a.detail.includes('hunter2'))).toBe(false);
  });

  it('refuses raw keys for adapters without sendRaw and for inactive sessions', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    (factory.last() as { sendRaw?: unknown }).sendRaw = undefined;
    await expect(manager.sendKeys(info.id, 'x', 'user')).rejects.toThrow(/does not accept raw keys/);
    await expect(manager.sendKeys('nope', 'x', 'user')).rejects.toThrow(/not active/);
  });

  it('records user actions in the audit log', () => {
    const { manager, audit } = setup();
    manager.auditUserAction('set_rules', { projectRoot: '/p', allowCommands: ['pnpm test'] });
    const entry = audit.list().find((a) => a.action === 'set_rules');
    expect(entry?.actor).toBe('user');
    expect(JSON.parse(entry!.detail)).toEqual({ projectRoot: '/p', allowCommands: ['pnpm test'] });
  });
});


describe('Claude hook path', () => {
  const pre = (tool: string, input: Record<string, unknown>, id: string | null = 'tu1', sessionId = 'claude-123') => ({
    tool_name: tool, tool_input: input, hook_event_name: 'PreToolUse' as const, session_id: sessionId, ...(id !== null ? { tool_use_id: id } : {}),
  });
  const post = (tool: string, input: Record<string, unknown>, id: string | null = 'tu1') => ({ ...pre(tool, input, id), hook_event_name: 'PostToolUse' as const });
  const failure = (tool: string, input: Record<string, unknown>, id = 'tu1') => ({ ...pre(tool, input, id), hook_event_name: 'PostToolUseFailure' as const });
  const auditRow = (audit: AuditLog, action: string) => {
    const row = audit.list().find((a) => a.action === action);
    return row && { ...row, detail: JSON.parse(row.detail) as Record<string, unknown> };
  };
  const resolved = (events: EventLog, id: string) =>
    events.forSession(id).filter((e) => e.event.type === 'permission_resolved').map((e) => e.event as Extract<SessionEvent, { type: 'permission_resolved' }>);

  it('allows by rule and records the decision', async () => {
    const { manager, events, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    const r = await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(info.projectRoot, 'a.ts') }));
    expect(r.decision).toBe('allow');
    expect(resolved(events, info.id)[0]).toMatchObject({ decidedBy: 'rule' });
    expect(auditRow(audit, 'permission_allow')?.detail).toMatchObject({ requestId: 'tu1' });
  });

  it('asks for risky tools, then records PostToolUse as an unverifiable system inference, not a user decision', async () => {
    const { manager, events, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect((await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm -rf build' }))).decision).toBe('ask');
    expect(auditRow(audit, 'permission_ask')?.detail).toMatchObject({ requestId: 'tu1' });
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    manager.hookPostToolUse(info.id, post('Bash', { command: 'rm -rf build' }));
    expect(manager.get(info.id)?.status).toBe('running');
    const last = resolved(events, info.id).at(-1)!;
    expect(last).toMatchObject({ requestId: 'tu1', decidedBy: 'system', decision: { behavior: 'allow' } });
    expect(last.decision.message).toMatch(/não verificável/);
    expect(resolved(events, info.id).some((e) => e.decidedBy === 'user')).toBe(false);
    const inferred = auditRow(audit, 'permission_inferred_allow');
    expect(inferred).toMatchObject({ actor: 'system', detail: { via: 'terminal', requestId: 'tu1' } });
    expect(audit.list().some((a) => a.actor === 'user' && a.action === 'permission_allow')).toBe(false);
  });

  it('denies for sessions that are not active', async () => {
    const { manager } = setup();
    expect((await manager.hookPreToolUse('nope', pre('Read', {}))).decision).toBe('deny');
  });

  it('denies once the session is terminal', async () => {
    const { manager } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.stop(info.id, 'bye', 'user');
    expect((await manager.hookPreToolUse(info.id, pre('Read', {}))).decision).toBe('deny');
  });

  it('passes the external session id to the adapter for resume', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(info.projectRoot, 'a.ts') }));
    expect(factory.last().externalSessionId).toBe('claude-123');
  });

  it('keeps the first external session id and audits later mismatches', async () => {
    const { manager, factory, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    const file = path.join(info.projectRoot, 'a.ts');
    await manager.hookPreToolUse(info.id, pre('Read', { file_path: file }, 'tu1', 'claude-123'));
    await manager.hookPreToolUse(info.id, pre('Read', { file_path: file }, 'tu2', 'claude-evil'));
    expect(factory.last().externalSessionId).toBe('claude-123');
    expect(auditRow(audit, 'external_session_id_mismatch')).toMatchObject({ actor: 'system' });
  });

  it('records tool_use on PostToolUse', async () => {
    const { manager, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm a' }));
    manager.hookPostToolUse(info.id, post('Bash', { command: 'rm a' }));
    expect(events.forSession(info.id).find((e) => e.event.type === 'tool_use')?.event).toMatchObject({ tool: 'Bash', input: { command: 'rm a' } });
  });

  it('parallel asks stay open (waiting_user) until each is resolved', async () => {
    const { manager, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm a' }, 'tu1'));
    await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm b' }, 'tu2'));
    // A later PreToolUse (parallel call) must not close the earlier asks.
    await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(info.projectRoot, 'a.ts') }, 'tu3'));
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    expect(events.unresolvedPermissionRequests(info.id).map((r) => r.id).sort()).toEqual(['tu1', 'tu2']);
    manager.hookPostToolUse(info.id, post('Bash', { command: 'rm a' }, 'tu1'));
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    manager.hookPostToolUse(info.id, post('Bash', { command: 'rm b' }, 'tu2'));
    expect(manager.get(info.id)?.status).toBe('running');
    expect(resolved(events, info.id).filter((e) => e.decision.behavior === 'deny')).toEqual([]);
  });

  it('PostToolBatch closes the asks still open as a system deny', async () => {
    const { manager, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm a' }, 'tu1'));
    await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm b' }, 'tu2'));
    manager.hookPostToolUse(info.id, post('Bash', { command: 'rm b' }, 'tu2'));
    manager.hookPostToolBatch(info.id, { hook_event_name: 'PostToolBatch', session_id: 'claude-123' });
    expect(resolved(events, info.id).find((e) => e.requestId === 'tu1')).toMatchObject({ decidedBy: 'system', decision: { behavior: 'deny', message: 'sem confirmação de execução' } });
    expect(manager.get(info.id)?.status).toBe('running');
    expect(events.unresolvedPermissionRequests(info.id)).toEqual([]);
  });

  it('records a corrective inferred allow when a tool runs after its ask was closed by inference', async () => {
    const { manager, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm a' }, 'tu1'));
    manager.hookStop(info.id, { hook_event_name: 'Stop' });
    manager.hookPostToolUse(info.id, post('Bash', { command: 'rm a' }, 'tu1'));
    const rows = audit.list().filter((a) => a.action === 'permission_inferred_allow').map((a) => JSON.parse(a.detail) as Record<string, unknown>);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requestId: 'tu1', via: 'terminal', corrects: 'permission_inferred_deny' });
  });

  it('PostToolUseFailure resolves that ask as a system deny', async () => {
    const { manager, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm a' }, 'tu1'));
    manager.hookPostToolUseFailure(info.id, failure('Bash', { command: 'rm a' }, 'tu1'));
    expect(resolved(events, info.id).at(-1)).toMatchObject({ requestId: 'tu1', decidedBy: 'system', decision: { behavior: 'deny', message: 'ferramenta falhou ou foi negada' } });
    expect(manager.get(info.id)?.status).toBe('running');
  });

  it('Stop clears every open terminal ask', async () => {
    const { manager, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm a' }, 'tu1'));
    manager.hookStop(info.id, { hook_event_name: 'Stop', session_id: 'claude-123' });
    expect(resolved(events, info.id).at(-1)).toMatchObject({ requestId: 'tu1', decidedBy: 'system', decision: { behavior: 'deny', message: 'sem confirmação de execução' } });
    expect(manager.get(info.id)?.status).toBe('running');
    expect(events.unresolvedPermissionRequests(info.id)).toEqual([]);
  });

  it('an ask without a usable tool_use_id still asks, and is closed at the end of the batch', async () => {
    const { manager, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    const batch = () => manager.hookPostToolBatch(info.id, { hook_event_name: 'PostToolBatch' });
    expect((await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm a' }, null))).decision).toBe('ask');
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    manager.hookPostToolUse(info.id, post('Bash', { command: 'rm a' }, null));
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    batch();
    expect(events.unresolvedPermissionRequests(info.id)).toEqual([]);
    expect(resolved(events, info.id).at(-1)).toMatchObject({ decidedBy: 'system', decision: { behavior: 'deny' } });
    expect(manager.get(info.id)?.status).toBe('running');

    expect((await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm b' }, 'x'.repeat(129)))).decision).toBe('ask');
    manager.hookPostToolUse(info.id, post('Bash', { command: 'rm b' }, 'x'.repeat(129)));
    batch();
    expect(events.unresolvedPermissionRequests(info.id)).toEqual([]);
    expect(manager.get(info.id)?.status).toBe('running');
  });

  it('uses a fresh request id when a tool_use_id is reused', async () => {
    const { manager, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    const file = path.join(info.projectRoot, 'a.ts');
    await manager.hookPreToolUse(info.id, pre('Read', { file_path: file }, 'tu1'));
    await manager.hookPreToolUse(info.id, pre('Read', { file_path: file }, 'tu1'));
    const ids = events.forSession(info.id).flatMap((e) => (e.event.type === 'permission_request' ? [e.event.request.id] : []));
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe('tu1');
    expect(ids[1]).not.toBe('tu1');
  });

  it('cancels terminal asks left open when the daemon restarts', async () => {
    const store = Store.open(':memory:');
    const first = setup({ store });
    const info = await first.manager.spawn(spec(), { actor: 'user' });
    await first.manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm -rf build' }));
    await first.manager.shutdown();
    const second = setup({ store });
    await second.manager.rehydrate();
    expect(second.events.unresolvedPermissionRequests(info.id)).toEqual([]);
  });

  it('in "autônomo total" a safe Bash is allowed by the level and audited with the rule and the verdict', async () => {
    const roots: string[] = [];
    const { manager, audit } = setup({ autonomy: (root) => (roots.push(root), 'autonomo_total') });
    const info = await manager.spawn(spec(), { actor: 'user' });
    const r = await manager.hookPreToolUse(info.id, pre('Bash', { command: 'ls -la' }));
    expect(r).toEqual({ decision: 'allow', reason: 'regra autonomy:autonomo_total' });
    expect(roots).toEqual([info.projectRoot]);
    expect(auditRow(audit, 'permission_allow')).toMatchObject({ actor: 'rule', detail: { rule: 'autonomy:autonomo_total', classifier: 'safe', tool: 'Bash' } });
  });

  it('in "autônomo total" a destructive Bash still asks, and the ask is audited with the verdict', async () => {
    const { manager, audit } = setup({ autonomy: () => 'autonomo_total' });
    const info = await manager.spawn(spec(), { actor: 'user' });
    const r = await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm -rf build' }));
    expect(r.decision).toBe('ask');
    expect(r.reason).toContain('destrutivo');
    expect(auditRow(audit, 'permission_ask')?.detail).toMatchObject({ classifier: 'destructive' });
  });

  it('in "autônomo total" a Bash reading outside the project asks, without a classifier in the audit', async () => {
    const { manager, audit } = setup({ autonomy: () => 'autonomo_total' });
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect((await manager.hookPreToolUse(info.id, pre('Bash', { command: 'cat ../x' }))).decision).toBe('ask');
    expect(auditRow(audit, 'permission_ask')?.detail).not.toHaveProperty('classifier');
  });

  it('a level other than "autônomo total" keeps the default gate and audits no classifier', async () => {
    const { manager, audit } = setup({ autonomy: () => 'automatico' });
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect((await manager.hookPreToolUse(info.id, pre('Bash', { command: 'ls -la' }))).decision).toBe('ask');
    expect((await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(info.projectRoot, 'a.ts') }, 'tu2'))).decision).toBe('allow');
    expect(auditRow(audit, 'permission_allow')?.detail).not.toHaveProperty('classifier');
  });

  it('a failing autonomy lookup falls back to "perguntar"', async () => {
    const { manager } = setup({
      autonomy: () => {
        throw new Error('kv quebrado');
      },
    });
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect((await manager.hookPreToolUse(info.id, pre('Bash', { command: 'ls -la' }))).decision).toBe('ask');
  });
});

describe('Plan 2A final: no approval by keystroke', () => {
  const pre = (tool: string, input: Record<string, unknown>, id = 'tu1') => ({
    tool_name: tool, tool_input: input, hook_event_name: 'PreToolUse' as const, session_id: 'claude-1', tool_use_id: id,
  });
  const OPEN_ASK = /há uma pergunta de permissão aberta; responda no attach/;

  it('refuses send while a Claude terminal ask is open, for every actor', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect((await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm -rf build' }))).decision).toBe('ask');
    for (const actor of ['user', 'system', 'rule'] as const) {
      await expect(manager.send(info.id, 'yes', actor)).rejects.toThrow(OPEN_ASK);
    }
    expect(factory.last().sent).toEqual([]);
    manager.hookStop(info.id, { hook_event_name: 'Stop' });
    await manager.send(info.id, 'next', 'user');
    expect(factory.last().sent).toEqual(['next']);
  });

  it('refuses send while a manager-pending ask is open', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'permission_request', request: { id: 'p1', tool: 'Bash', input: { command: 'rm x' }, summary: '' } });
    await expect(manager.send(info.id, 'y', 'user')).rejects.toThrow(OPEN_ASK);
    expect(factory.last().sent).toEqual([]);
  });

  it('refuses send while the session is waiting_user even without a tracked ask', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'status', status: 'waiting_user' });
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    await expect(manager.send(info.id, 'y', 'user')).rejects.toThrow(OPEN_ASK);
    expect(factory.last().sent).toEqual([]);
  });

  it('does not deliver the initial prompt while an ask is open, without failing the session', async () => {
    const { manager, factory, events } = setup();
    const orig = factory.create.bind(factory);
    factory.create = (i) => {
      const a = orig(i);
      a.start = async () => {
        a.started = true;
        a.emit({ type: 'permission_request', request: { id: 'p1', tool: 'Bash', input: { command: 'rm x' }, summary: '' } });
      };
      return a;
    };
    const info = await manager.spawn({ ...spec(), initialPrompt: 'yes' }, { actor: 'user' });
    expect(factory.last().sent).toEqual([]);
    expect(info.status).toBe('waiting_user');
    expect(events.forSession(info.id).some((e) => e.event.type === 'output' && e.event.stream === 'system' && OPEN_ASK.test(e.event.text))).toBe(true);
  });

  it('gives the adapter a submit guard that is false while an ask is open', async () => {
    const { manager, factory } = setup();
    let guard: (() => boolean) | undefined;
    const orig = factory.create.bind(factory);
    factory.create = (i) => {
      const a = orig(i) as ReturnType<typeof orig> & { setSubmitGuard?: (g: () => boolean) => void };
      a.setSubmitGuard = (g) => {
        guard = g;
      };
      return a;
    };
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect(guard?.()).toBe(true);
    await manager.hookPreToolUse(info.id, pre('Bash', { command: 'rm -rf build' }));
    expect(guard?.()).toBe(false);
    manager.hookStop(info.id, { hook_event_name: 'Stop' });
    expect(guard?.()).toBe(true);
  });

  it('does not send the initial prompt itself when the adapter delivers it at launch, but audits it', async () => {
    const { manager, factory, audit, events } = setup();
    const orig = factory.create.bind(factory);
    factory.create = (i) => Object.assign(orig(i), { deliversInitialPrompt: true });
    const info = await manager.spawn({ ...spec(), initialPrompt: 'olá' }, { actor: 'user' });
    expect(info.status).toBe('running');
    expect(factory.last().sent).toEqual([]);
    const row = audit.list().find((a) => a.action === 'send_input');
    expect(JSON.parse(row!.detail)).toMatchObject({ sessionId: info.id, text: 'olá', via: 'launch' });
    expect(events.forSession(info.id).some((e) => e.event.type === 'output' && e.event.stream === 'user' && e.event.text === 'olá')).toBe(true);
  });

  it('a hand-off summary as the initial prompt is audited by size only (delivered at launch)', async () => {
    const { manager, factory, audit } = setup();
    const orig = factory.create.bind(factory);
    factory.create = (i) => Object.assign(orig(i), { deliversInitialPrompt: true });
    const info = await manager.spawn({ ...spec(), initialPrompt: 'resumo secreto da conversa' }, { actor: 'user', auditInitialPromptChars: true });
    const rows = audit.list().filter((a) => a.action === 'send_input');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.detail)).toEqual({ sessionId: info.id, chars: 'resumo secreto da conversa'.length, via: 'launch' });
    expect(audit.list().some((a) => a.detail.includes('secreto'))).toBe(false);
  });

  it('a hand-off summary typed into an agent that cannot take it at launch is audited by size only too', async () => {
    const { manager, audit } = setup();
    const info = await manager.spawn({ ...spec(), initialPrompt: 'resumo secreto da conversa' }, { actor: 'user', auditInitialPromptChars: true });
    const rows = audit.list().filter((a) => a.action === 'send_input');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.detail)).toEqual({ sessionId: info.id, chars: 'resumo secreto da conversa'.length });
    expect(audit.list().some((a) => a.detail.includes('secreto'))).toBe(false);
    // a normal "Nova sessão" with a prompt keeps the text, as before
    const plain = await manager.spawn({ ...spec(), initialPrompt: 'olá mundo' }, { actor: 'user' });
    expect(audit.list().filter((a) => a.action === 'send_input').map((a) => JSON.parse(a.detail)).at(-1)).toEqual({ sessionId: plain.id, text: 'olá mundo' });
  });
});

describe('Plan 2A final: shutdown during spawn', () => {
  it('keeps the session resumable when start fails because the daemon is shutting down', async () => {
    const { manager, factory, events } = setup();
    let rejectStart: (e: Error) => void = () => {};
    const orig = factory.create.bind(factory);
    factory.create = (i) => {
      const a = orig(i);
      a.start = () => new Promise<void>((_, rej) => { rejectStart = rej; });
      return a;
    };
    const spawned = manager.spawn(spec(), { actor: 'user' });
    await new Promise((r) => setTimeout(r, 10));
    await manager.shutdown();
    rejectStart(new Error('sessão PTY parada antes de ficar pronta'));
    const info = await spawned;
    expect(info.status).toBe('starting');
    expect(events.forSession(info.id).some((e) => e.event.type === 'error')).toBe(false);
  });
});

describe('SessionManager rehydrate root validation', () => {
  it('stops sessions whose projectRoot is no longer valid', async () => {
    const store = Store.open(':memory:');
    const gone = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-sm-gone-'));
    const first = setup({ store });
    const bad = await first.manager.spawn(spec(gone), { actor: 'user' });
    const good = await first.manager.spawn(spec(), { actor: 'user' });
    await first.manager.shutdown();
    fs.rmSync(gone, { recursive: true, force: true });

    const second = setup({ store });
    await second.manager.rehydrate();
    expect(second.manager.get(bad.id)?.status).toBe('stopped');
    const err = second.events.forSession(bad.id).find((e) => e.event.type === 'error');
    expect(err?.event).toMatchObject({ code: 'invalid_project_root' });
    expect(second.manager.get(good.id)?.status).toBe('running');
    expect(second.factory.created.map((a) => a.info.id)).toEqual([good.id]);
  });

  it('stops sessions whose projectRoot became protected', async () => {
    const store = Store.open(':memory:');
    const first = setup({ store });
    const info = await first.manager.spawn(spec(), { actor: 'user' });
    await first.manager.shutdown();
    const second = setup({ store, protectedPaths: [path.join(PROJECT, 'data')] });
    await second.manager.rehydrate();
    expect(second.manager.get(info.id)?.status).toBe('stopped');
    expect(second.events.forSession(info.id).some((e) => e.event.type === 'error' && e.event.code === 'invalid_project_root')).toBe(true);
  });
});

describe('SessionManager brain actor', () => {
  it('sanitizes brain input, marks it in the log and audits it as brain', async () => {
    const { manager, factory, events, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.send(info.id, 'ls\x1b[31m -la\x07\r\n\tok\x00\x9b2J\u0085\x1b]0;title\x07', 'brain');
    expect(factory.last().sent).toEqual(['ls -la\n\tok']);
    const userOut = events.forSession(info.id).filter((e) => e.event.type === 'output' && e.event.stream === 'user');
    expect(userOut.map((e) => (e.event as { text: string }).text)).toEqual(['[jarbas] ls -la\n\tok']);
    const row = audit.list().find((a) => a.action === 'send_input');
    expect(row?.actor).toBe('brain');
    expect(row?.detail).toContain('ls -la');
  });

  it('keeps user input unchanged', async () => {
    const { manager, factory, events } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.send(info.id, 'echo \x1b[1mhi', 'user');
    expect(factory.last().sent).toEqual(['echo \x1b[1mhi']);
    expect(events.forSession(info.id).some((e) => e.event.type === 'output' && e.event.text === 'echo \x1b[1mhi')).toBe(true);
  });

  it('refuses brain input while a permission ask is open, auditing as brain', async () => {
    const { manager, factory, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'permission_request', request: { id: 'p', tool: 'Bash', input: { command: 'rm -rf x' }, summary: 's' } });
    await expect(manager.send(info.id, 'yes', 'brain')).rejects.toThrow(/pergunta de permissão aberta/);
    expect(factory.last().sent).toEqual([]);
    expect(audit.list().find((a) => a.action === 'send_refused')?.actor).toBe('brain');
  });

  it('refuses brain input that is empty after sanitizing, auditing the refusal as brain', async () => {
    const { manager, factory, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await expect(manager.send(info.id, '\x1b[2J\x00​', 'brain')).rejects.toThrow();
    expect(factory.last().sent).toEqual([]);
    const row = audit.list().find((a) => a.action === 'send_refused');
    expect(row?.actor).toBe('brain');
    expect(JSON.parse(row!.detail)).toMatchObject({ sessionId: info.id, reason: 'empty_after_sanitize' });
  });

  it('refuses a brain spawn whose initial prompt is empty after sanitizing, auditing it', async () => {
    const { manager, audit } = setup();
    await expect(manager.spawn({ ...spec(), initialPrompt: '\x07\x1b[0m' }, { actor: 'brain' })).rejects.toThrow();
    expect(manager.list()).toEqual([]);
    const row = audit.list().find((a) => a.action === 'send_refused');
    expect(row?.actor).toBe('brain');
    expect(JSON.parse(row!.detail)).toMatchObject({ reason: 'empty_after_sanitize', initialPrompt: true });
  });

  it('maps lone CR to LF and strips Unicode format and separator characters from brain input', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.send(info.id, 'a\rb‮​c d e﻿', 'brain');
    expect(factory.last().sent).toEqual(['a\nbcde']);
  });

  it('spawns brain sessions as workers, audited as brain, with a sanitized initial prompt', async () => {
    const { manager, factory, audit, events } = setup();
    const info = await manager.spawn({ ...spec(), initialPrompt: 'do\x1b[0m it\x07' }, { actor: 'brain', role: 'brain' });
    expect(info.role).toBe('worker');
    expect(info.initialPrompt).toBe('do it');
    expect(factory.last().sent).toEqual(['do it']);
    const row = audit.list().find((a) => a.action === 'spawn_session');
    expect(row?.actor).toBe('brain');
    expect(row?.detail).toContain('"role":"worker"');
    expect(events.forSession(info.id).some((e) => e.event.type === 'output' && e.event.text === '[jarbas] do it')).toBe(true);
  });

  it('marks a launch-delivered brain initial prompt too', async () => {
    const { manager, factory, events } = setup();
    const orig = factory.create.bind(factory);
    factory.create = (i) => Object.assign(orig(i), { deliversInitialPrompt: true });
    const info = await manager.spawn({ ...spec(), initialPrompt: 'go\x1b[1m' }, { actor: 'brain' });
    expect(factory.last().info.initialPrompt).toBe('go');
    expect(events.forSession(info.id).some((e) => e.event.type === 'output' && e.event.text === '[jarbas] go')).toBe(true);
  });
});

describe('SessionManager readSession', () => {
  it('returns metadata and recent stdout/assistant output, ANSI-stripped and redacted', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn({ ...spec(), title: 'Build' }, { actor: 'user' });
    const a = factory.last();
    a.emit({ type: 'output', stream: 'stdout', text: '\x1b[32mcompiled\x1b[0m ' });
    a.emit({ type: 'output', stream: 'system', text: 'SYSTEM-NOISE' });
    await manager.send(info.id, 'USER-TEXT', 'user');
    // A secret split across two chunks must still be redacted.
    a.emit({ type: 'output', stream: 'assistant', text: 'key sk-ant-api03-abcdefghij' });
    a.emit({ type: 'output', stream: 'assistant', text: 'klmnopqrstu done' });
    const r = manager.readSession(info.id);
    expect(r).toMatchObject({ status: 'running', title: 'Build', preset: 'shell', projectRoot: PROJECT });
    expect(r.output).toContain('compiled');
    expect(r.output).toContain('done');
    expect(r.output).not.toContain('\x1b');
    expect(r.output).not.toContain('SYSTEM-NOISE');
    expect(r.output).not.toContain('USER-TEXT');
    expect(r.output).not.toContain('abcdefghij');
    expect(r.output).toContain('[REDACTED]');
  });

  it('cuts from the end at maxChars', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    for (let i = 0; i < 50; i++) factory.last().emit({ type: 'output', stream: 'stdout', text: `line-${i}\n` });
    const r = manager.readSession(info.id, 20);
    expect(r.output.length).toBe(20);
    expect(r.output.endsWith('line-49\n')).toBe(true);
    expect(manager.readSession(info.id).output.startsWith('line-0\n')).toBe(true);
  });

  it('clamps maxChars to [1, 64000], defaulting on NaN/Infinity', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    for (let i = 0; i < 80; i++) factory.last().emit({ type: 'output', stream: 'stdout', text: `${'z '.repeat(499)}z\n` });
    expect(manager.readSession(info.id, 1e9).output.length).toBe(64_000);
    expect(manager.readSession(info.id, Number.POSITIVE_INFINITY).output.length).toBe(8000);
    expect(manager.readSession(info.id, Number.NaN).output.length).toBe(8000);
    expect(manager.readSession(info.id, 0).output.length).toBe(1);
    expect(manager.readSession(info.id, -5).output.length).toBe(1);
  });

  it('keeps the oldest chunk as redaction context and drops its possibly truncated first line', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: `${'f '.repeat(4500)}\nexport DB_PASSWORD=hunter2hun` });
    factory.last().emit({
      type: 'output',
      stream: 'stdout',
      text: `ter2SECRETTAIL\ntoken="${'s'.repeat(200)}"\n${'g '.repeat(3900)}`,
    });
    const out = manager.readSession(info.id).output;
    expect(out).not.toContain('ter2SECRETTAIL');
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('sssss');
    expect(out.endsWith('g '.repeat(3900))).toBe(true);
  });

  it('drops the first line of a read that stopped early only when it may continue unread output', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: 'never-read\n' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: `${'w'.repeat(20)}\n` });
    factory.last().emit({ type: 'output', stream: 'stdout', text: `${'v '.repeat(10_000)}\nlast` });
    // The older chunk ended a line: the read starts at a line boundary, nothing is dropped.
    expect(manager.readSession(info.id, 10).output).toBe(`${'v '.repeat(10_000)}\nlast`.slice(-10));
    expect(manager.readSession(info.id, 64_000).output).toBe(`never-read\n${'w'.repeat(20)}\n${'v '.repeat(10_000)}\nlast`);
    factory.last().emit({ type: 'output', stream: 'stdout', text: 'x '.repeat(10_000) });
    // The newest chunk alone fills the window and continues the "last" line: that first line goes.
    expect(manager.readSession(info.id, 10).output).toBe('');
  });

  it('counts the read window on visible text, so control-character noise cannot hide older output', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: 'OLDER-LINE\n' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: '\x00'.repeat(20_000) });
    factory.last().emit({ type: 'output', stream: 'stdout', text: 'tail' });
    expect(manager.readSession(info.id).output).toBe('OLDER-LINE\ntail');
  });

  it('maps lone CR to LF and limits an unterminated OSC to its line', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: '10%\r50%\x1b]0;half' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: ' title\nvisible' });
    expect(manager.readSession(info.id).output).toBe('10%\n50%\nvisible');
  });

  it('works for terminal sessions and rejects unknown ones', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: 'bye' });
    await manager.stop(info.id, 'x', 'user');
    expect(manager.readSession(info.id)).toMatchObject({ status: 'stopped', output: 'bye' });
    expect(() => manager.readSession('nope')).toThrow(/not found/);
  });
});

describe('SessionManager readSession private-key windows', () => {
  it('never exposes a private key body line, wherever the chunks split and the window starts', async () => {
    const keys = Array.from({ length: 5 }, () =>
      generateKeyPairSync('rsa', { modulusLength: 4096 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    );
    const bodyLines = keys.flatMap((k) => k.split('\n').filter((l) => l.length >= 16 && !l.startsWith('-----')));
    let filler = '';
    for (let i = 0; filler.length < 30_000; i++) filler += `filler line ${i} of the build log\n`;
    const text = `${filler}$ cat keys/*.pem\n${keys.join('')}$ done\n`;
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const { manager, factory } = setup();
    for (let run = 0; run < 220; run++) {
      const info = await manager.spawn(spec(), { actor: 'user' });
      const adapter = factory.last();
      for (let at = 0; at < text.length; ) {
        const size = 1000 + Math.floor(rand() * 7193);
        adapter.emit({ type: 'output', stream: 'stdout', text: text.slice(at, at + size) });
        at += size;
      }
      for (const max of [8000, 2000, 64_000]) {
        const out = manager.readSession(info.id, max).output;
        const leaked = bodyLines.find((l) => out.includes(l));
        expect(leaked, `run ${run}, maxChars ${max}`).toBeUndefined();
      }
      await manager.stop(info.id, 'done', 'user');
    }
  }, 120_000);

  it('redacts an orphan END block and a headerless PuTTY body when the read stopped early', async () => {
    const { manager, factory } = setup();
    const body = 'q w\n'.repeat(19_000); // fills a 64000-char window on its own, so the header chunk stays unread
    const info = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: '-----BEGIN RSA PRIVATE KEY-----\n' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: `${body}mid-body-line\n-----END RSA PRIVATE KEY-----\nafter\n` });
    const out = manager.readSession(info.id, 64_000).output;
    expect(out).not.toContain('mid-body-line');
    expect(out.endsWith('after\n')).toBe(true);
    const s2 = await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: 'PuTTY-User-Key-File-3: ssh-rsa\nPrivate-Lines: 3\n' });
    factory.last().emit({ type: 'output', stream: 'stdout', text: `${body}AAAAputtybody\nPrivate-MAC: abc\nafter\n` });
    expect(manager.readSession(s2.id, 64_000).output).not.toContain('AAAAputtybody');
  });

  it('replaces long base64-looking lines in brain reads', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    const b64 = 'Ab0+/'.repeat(14);
    factory.last().emit({ type: 'output', stream: 'stdout', text: `ok\n${b64}==\nshort ${b64}\n${'A'.repeat(63)}\n` });
    expect(manager.readSession(info.id).output).toBe(`ok\n[REDACTED:base64]\nshort ${b64}\n${'A'.repeat(63)}\n`);
  });
});

describe('Plan 2B brain context helpers', () => {
  const stop = { hook_event_name: 'Stop' as const };
  it('isIdle: busy from spawn until a Stop hook; busy again after any send or Enter key, until the next Stop', async () => {
    const { manager } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect(manager.isIdle(info.id)).toBe(false); // no hook event since spawn
    manager.hookStop(info.id, stop);
    expect(manager.isIdle(info.id)).toBe(true);
    await manager.send(info.id, 'faça x', 'user');
    expect(manager.isIdle(info.id)).toBe(false);
    manager.hookStop(info.id, stop);
    expect(manager.isIdle(info.id)).toBe(true);
    await manager.send(info.id, 'faça y', 'brain');
    expect(manager.isIdle(info.id)).toBe(false);
    manager.hookStop(info.id, stop);
    // raw keys without Enter keep it idle; Enter (CR or LF) starts a turn
    await manager.sendKeys(info.id, 'abc', 'user');
    expect(manager.isIdle(info.id)).toBe(true);
    await manager.sendKeys(info.id, '\r', 'user');
    expect(manager.isIdle(info.id)).toBe(false);
    manager.hookStop(info.id, stop);
    // tool activity means a turn is running
    await manager.hookPreToolUse(info.id, { tool_name: 'Read', tool_input: { file_path: path.join(info.projectRoot, 'a') }, hook_event_name: 'PreToolUse' });
    expect(manager.isIdle(info.id)).toBe(false);
  });

  it('isIdle: a busy session with no Stop (Esc) turns idle after a long silence; activity restarts the clock; open asks keep it busy', async () => {
    const { manager, factory, audit, tick } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.send(info.id, 'faça x', 'user');
    tick(60_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(false); // quiet, but not for long enough yet
    factory.last().emit({ type: 'output', stream: 'stdout', text: 'spinner' }); // output restarts the clock
    tick(60_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(false);
    tick(31_000); // 91 s of silence since the last output
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(true);
    const row = audit.list().find((a) => a.action === 'busy_cleared_by_silence');
    expect(row).toBeDefined();
    expect(JSON.stringify(row)).not.toContain('faça x');
    // a new input makes it busy again
    await manager.send(info.id, 'faça y', 'user');
    expect(manager.isIdle(info.id)).toBe(false);
  });

  it('isIdle: attached with nothing sent (a resume or restore without a request), a short silence already means idle', async () => {
    const { manager, factory, tick } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect(manager.isIdle(info.id)).toBe(false);
    factory.last().emit({ type: 'output', stream: 'stdout', text: 'startup' });
    tick(5_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(false); // still printing its startup
    tick(4_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(true); // 9 s quiet: at its prompt
    // once something was sent, the long rule applies again
    await manager.send(info.id, 'faça x', 'user');
    tick(9_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(false);
  });

  it('isIdle: an initial prompt never gets the short startup rule', async () => {
    const { manager, tick } = setup();
    const info = await manager.spawn({ ...spec(), initialPrompt: 'oi' }, { actor: 'user' });
    tick(20_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(false);
  });

  it('isIdle: the silence recovery never fires while an ask is open', async () => {
    const { manager, tick } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.hookPreToolUse(info.id, { tool_name: 'Bash', tool_input: { command: 'rm -rf x' }, tool_use_id: 't1', hook_event_name: 'PreToolUse' });
    expect(manager.hasOpenAsks(info.id)).toBe(true);
    tick(10 * 60_000);
    manager.checkStalled();
    expect(manager.isIdle(info.id)).toBe(false);
  });

  it('isIdle: an initial prompt starts busy; unknown, stopped and rehydrated sessions are not idle until a Stop', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-idle-'));
    const file = path.join(dir, 'j.db');
    try {
      const first = setup({ store: Store.open(file) });
      const info = await first.manager.spawn({ ...spec(), initialPrompt: 'oi' }, { actor: 'user' });
      expect(first.manager.isIdle(info.id)).toBe(false);
      first.manager.hookStop(info.id, stop);
      expect(first.manager.isIdle(info.id)).toBe(true);
      expect(first.manager.isIdle('missing')).toBe(false);
      await first.manager.shutdown();
      first.store.close();
      const second = setup({ store: Store.open(file) });
      second.sessions.setResumeState(info.id, 'state');
      await second.manager.rehydrate();
      expect(second.manager.get(info.id)?.status).toBe('running');
      expect(second.manager.isIdle(info.id)).toBe(true); // a restart ended any turn: back idle, no wait for a hook
      await second.manager.send(info.id, 'faça y', 'user');
      expect(second.manager.isIdle(info.id)).toBe(false);
      second.manager.hookStop(info.id, stop);
      expect(second.manager.isIdle(info.id)).toBe(true);
      await second.manager.stop(info.id, 'bye', 'user');
      expect(second.manager.isIdle(info.id)).toBe(false);
      await second.manager.shutdown();
      second.store.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hasOpenAsks is read-only and reflects open asks for a session', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect(manager.hasOpenAsks(info.id)).toBe(false);
    expect(manager.hasOpenAsks('missing')).toBe(false);
    factory.last().emit({ type: 'permission_request', request: { id: 'p', tool: 'Bash', input: { command: 'rm -rf x' }, summary: 's' } });
    expect(manager.hasOpenAsks(info.id)).toBe(true);
    expect(manager.hasOpenAsks(info.id)).toBe(true);
    await manager.respondPermission(info.id, 'p', { behavior: 'deny' }, 'user');
    expect(manager.hasOpenAsks(info.id)).toBe(false);
  });

  it('spawnActor reads who spawned a session from the append-only audit log (survives restart)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-spawn-actor-'));
    const file = path.join(dir, 'j.db');
    try {
      const first = setup({ store: Store.open(file) });
      const byBrain = await first.manager.spawn(spec(), { actor: 'brain' });
      const byUser = await first.manager.spawn(spec(), { actor: 'user' });
      await first.manager.shutdown();
      first.store.close();
      const store = Store.open(file);
      const audit = new AuditLog(store);
      expect(audit.spawnActor(byBrain.id)).toBe('brain');
      expect(audit.spawnActor(byUser.id)).toBe('user');
      expect(audit.spawnActor('nope')).toBeUndefined();
      // A session id appearing in other actions (or inside other values) is not a spawn by that actor.
      audit.record('brain', 'send_input', { sessionId: byUser.id });
      audit.record('brain', 'spawn_session', { sessionId: 'other', title: byUser.id });
      expect(audit.spawnActor(byUser.id)).toBe('user');
      store.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spawnActor ignores audit rows whose detail is not valid JSON', () => {
    const store = Store.open(':memory:');
    store.db.prepare('INSERT INTO audit (ts, actor, action, detail) VALUES (1, ?, ?, ?)').run('brain', 'spawn_session', 'not json');
    const audit = new AuditLog(store);
    audit.record('user', 'spawn_session', { sessionId: 'x' });
    expect(audit.spawnActor('x')).toBe('user');
    // Real ids are UUIDs: redaction of the detail must keep them intact.
    const id = '3f2b8c1e-9d4a-4f6b-8e2a-1c5d7e9f0a3b';
    audit.record('brain', 'spawn_session', { sessionId: id });
    expect(audit.spawnActor(id)).toBe('brain');
  });

  it('spawnActor uses the spawn index and caches found actors (immutable once recorded)', () => {
    const store = Store.open(':memory:');
    const audit = new AuditLog(store);
    audit.record('brain', 'spawn_session', { sessionId: 'k' });
    const plan = store.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT actor FROM audit WHERE action = 'spawn_session' " +
          "AND (CASE WHEN json_valid(detail) THEN json_extract(detail, '$.sessionId') END) = ? ORDER BY id LIMIT 1",
      )
      .all('k') as { detail: string }[];
    expect(plan.map((r) => r.detail).join(' ')).toContain('audit_spawn_session');
    expect(audit.spawnActor('k')).toBe('brain');
    const prepare = vi.spyOn(store.db, 'prepare');
    expect(audit.spawnActor('k')).toBe('brain');
    expect(prepare).not.toHaveBeenCalled();
    // Unknown ids are not cached: a later spawn is still seen.
    expect(audit.spawnActor('later')).toBeUndefined();
    audit.record('user', 'spawn_session', { sessionId: 'later' });
    expect(audit.spawnActor('later')).toBe('user');
  });
});

describe('Plan 3A: resize and UserPromptSubmit', () => {
  it('UserPromptSubmit marks the session busy (a queued message submitted between Stop and the next tool)', async () => {
    const { manager } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    manager.hookStop(info.id, { hook_event_name: 'Stop' });
    expect(manager.isIdle(info.id)).toBe(true);
    manager.hookUserPromptSubmit(info.id, { hook_event_name: 'UserPromptSubmit', session_id: 'c-1' });
    expect(manager.isIdle(info.id)).toBe(false);
    manager.hookStop(info.id, { hook_event_name: 'Stop' });
    expect(manager.isIdle(info.id)).toBe(true);
    // unknown sessions are ignored
    expect(() => manager.hookUserPromptSubmit('nope', { hook_event_name: 'UserPromptSubmit' })).not.toThrow();
  });

  it('resize reaches the adapter of a live session; unknown sessions are refused', async () => {
    const { manager, factory } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.resize(info.id, 120, 40);
    expect(factory.last().resizes).toEqual([{ cols: 120, rows: 40 }]);
    await expect(manager.resize('nope', 80, 24)).rejects.toThrow();
  });
});

describe('Claude hook path — asking the user (permission cards)', () => {
  const pre = (tool: string, input: Record<string, unknown>, id = 'tu1') => ({
    tool_name: tool, tool_input: input, hook_event_name: 'PreToolUse' as const, session_id: 'claude-123', tool_use_id: id,
  });
  const gate = () => {
    let release: (v: 'allow' | 'deny' | 'unavailable') => void = () => {};
    const calls: { req: { sessionId: string; projectRoot: string; tool: string; input: Record<string, unknown> }; signal: AbortSignal }[] = [];
    const askUser: NonNullable<SessionManagerDeps['askUser']> = (req, signal) => {
      calls.push({ req, signal });
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    return { askUser, calls, release: (v: 'allow' | 'deny' | 'unavailable') => release(v) };
  };
  const resolvedOf = (events: EventLog, id: string) =>
    events.forSession(id).filter((e) => e.event.type === 'permission_resolved').map((e) => e.event as Extract<SessionEvent, { type: 'permission_resolved' }>);

  it('holds the answer while the user decides, and an allow click lets the tool run (recorded as the user)', async () => {
    const g = gate();
    const { manager, events, audit } = setup({ askUser: g.askUser });
    const info = await manager.spawn(spec(), { actor: 'user' });
    const pending = manager.hookPreToolUse(info.id, pre('Bash', { command: 'pnpm test' }));
    let settled = false;
    void pending.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(g.calls[0]?.req).toMatchObject({ sessionId: info.id, projectRoot: info.projectRoot, tool: 'Bash', input: { command: 'pnpm test' } });
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    g.release('allow');
    expect(await pending).toMatchObject({ decision: 'allow' });
    expect(resolvedOf(events, info.id).at(-1)).toMatchObject({ requestId: 'tu1', decidedBy: 'user', decision: { behavior: 'allow' } });
    expect(audit.list().some((a) => a.actor === 'user' && a.action === 'permission_allow')).toBe(true);
    expect(manager.get(info.id)?.status).toBe('running');
  });

  it('a refusal click denies with the card reason', async () => {
    const g = gate();
    const { manager, events } = setup({ askUser: g.askUser });
    const info = await manager.spawn(spec(), { actor: 'user' });
    const pending = manager.hookPreToolUse(info.id, pre('Bash', { command: 'pnpm test' }));
    g.release('deny');
    expect(await pending).toEqual({ decision: 'deny', reason: 'recusado no cartão' });
    expect(resolvedOf(events, info.id).at(-1)).toMatchObject({ decidedBy: 'user', decision: { behavior: 'deny' } });
    expect(manager.get(info.id)?.status).toBe('running');
  });

  it('unavailable (timeout, no control client, shutting down) falls back to the terminal prompt, never to an allow', async () => {
    const g = gate();
    const { manager, events } = setup({ askUser: g.askUser });
    const info = await manager.spawn(spec(), { actor: 'user' });
    const pending = manager.hookPreToolUse(info.id, pre('Bash', { command: 'pnpm test' }));
    g.release('unavailable');
    expect((await pending).decision).toBe('ask');
    expect(manager.get(info.id)?.status).toBe('waiting_user');
    // the terminal answer is later inferred from what the hooks see, never recorded as a user decision
    manager.hookPostToolUse(info.id, { ...pre('Bash', { command: 'pnpm test' }), hook_event_name: 'PostToolUse' });
    expect(resolvedOf(events, info.id).at(-1)).toMatchObject({ decidedBy: 'system' });
  });

  it('an askUser that throws is an ask, not an allow', async () => {
    const { manager } = setup({ askUser: () => Promise.reject(new Error('boom')) });
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect((await manager.hookPreToolUse(info.id, pre('Bash', { command: 'pnpm test' }))).decision).toBe('ask');
  });

  it('a rule allow never asks the user', async () => {
    const g = gate();
    const { manager } = setup({ askUser: g.askUser });
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect((await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(info.projectRoot, 'a.ts') }))).decision).toBe('allow');
    expect(g.calls).toEqual([]);
  });

  it('a session that stopped while the card was open never gets an allow', async () => {
    const g = gate();
    const { manager } = setup({ askUser: g.askUser });
    const info = await manager.spawn(spec(), { actor: 'user' });
    const pending = manager.hookPreToolUse(info.id, pre('Bash', { command: 'pnpm test' }));
    await manager.stop(info.id, 'test', 'user');
    g.release('allow');
    expect((await pending).decision).toBe('deny');
  });

  it('passes an abort signal that the caller controls', async () => {
    const g = gate();
    const { manager } = setup({ askUser: g.askUser });
    const info = await manager.spawn(spec(), { actor: 'user' });
    const ac = new AbortController();
    void manager.hookPreToolUse(info.id, pre('Bash', { command: 'pnpm test' }), ac.signal);
    expect(g.calls[0]?.signal).toBe(ac.signal);
  });

  it('previewGate says what the gate would answer now for an open request', async () => {
    const { manager, rules } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    expect(manager.previewGate(info.id, 'Bash', { command: 'pnpm test' })?.decision).toBe('ask');
    rules.addLearned(info.projectRoot, { kind: 'command_exact', value: 'pnpm test', origin: 'card' });
    expect(manager.previewGate(info.id, 'Bash', { command: 'pnpm test' })).toMatchObject({ decision: 'allow', rule: 'learned:exact' });
    expect(manager.previewGate('nope', 'Bash', { command: 'pnpm test' })).toBeUndefined();
  });
});

describe('permission_ask audit holds a code, never the command nor a path', () => {
  const SECRET = 'zzz-segredo-unico';
  const pre = (tool: string, input: Record<string, unknown>) => ({
    tool_name: tool, tool_input: input, hook_event_name: 'PreToolUse' as const, session_id: 'claude-123', tool_use_id: 'tu1',
  });
  const asks = (audit: AuditLog) => audit.list().filter((a) => a.action === 'permission_ask');

  it('hook path: a destructive Bash leaves a code and no trace of the command or the project', async () => {
    const { manager, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.hookPreToolUse(info.id, pre('Bash', { command: `rm -rf /tmp/${SECRET}` }));
    const row = asks(audit)[0]!;
    expect(row.detail).not.toContain(SECRET);
    expect(row.detail).not.toContain(info.projectRoot);
    expect(row.detail).not.toContain('"input"');
    expect(JSON.parse(row.detail)).toMatchObject({ sessionId: info.id, requestId: 'tu1', tool: 'Bash', reason: 'ask_not_in_rules' });
  });

  it('hook path: a read outside the project is ask_path, without the path', async () => {
    const { manager, audit } = setup();
    const info = await manager.spawn(spec(), { actor: 'user' });
    await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(os.tmpdir(), SECRET, 'x.txt') }));
    const row = asks(audit)[0]!;
    expect(row.detail).not.toContain(SECRET);
    expect(JSON.parse(row.detail).reason).toBe('ask_path');
  });

  it('adapter path: the same, and the classifier code stays', async () => {
    const { manager, factory, audit } = setup({ autonomy: () => 'autonomo_total' });
    await manager.spawn(spec(), { actor: 'user' });
    factory.last().emit({ type: 'permission_request', request: { id: 'p9', tool: 'Bash', input: { command: `rm -rf ${SECRET}` }, summary: '' } });
    const row = asks(audit)[0]!;
    expect(row.detail).not.toContain(SECRET);
    expect(JSON.parse(row.detail)).toMatchObject({ tool: 'Bash', reason: 'ask_destructive', classifier: 'destructive' });
  });

  it('every audit row of an ask, with a card answered, is free of the command', async () => {
    const answered = setup({ askUser: () => Promise.resolve('allow') });
    const info = await answered.manager.spawn(spec(), { actor: 'user' });
    await answered.manager.hookPreToolUse(info.id, pre('Bash', { command: `curl https://example.com/${SECRET}` }));
    expect(JSON.stringify(answered.audit.list(1000))).not.toContain(SECRET);
  });
});
