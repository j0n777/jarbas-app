import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AuditLog, EventLog, RulesRepo, SessionManager, type SessionManagerDeps, SessionRepo, Store } from '../src/index';
import { FakeAdapterFactory } from '../src/testing/index';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-agy-screen-')));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

// as agy 1.6.6 draws them
const TRUST = '\u001b[1m\u001b[93m\u001b[HAccessing workspace:\u001b[m\u001b[K\r\n\u001b[K\r\nDo you trust the contents of this project?\u001b[K\r\n\u001b[94m\r\n> Yes, I trust this folder\u001b[m\u001b[K\r\n  \u001b[90mNo, exit\u001b[m\r\n  enter Confirm';
const READY = '\u001b[2J\u001b[H> \r\n\u001b[90m?\u001b[1Cfor\u001b[1Cshortcuts\u001b[m';

async function setup(over: Partial<SessionManagerDeps> = {}, preset = 'antigravity') {
  const store = Store.open(':memory:');
  const audit = new AuditLog(store, () => 1);
  const factory = new FakeAdapterFactory();
  const events = new EventLog(store, () => 1);
  const manager = new SessionManager({
    nodeId: 'local', sessions: new SessionRepo(store), events, audit, rules: new RulesRepo(store),
    factories: { pty: factory }, agyReadyWaitMs: 40, ...over,
  });
  const s = await manager.spawn({ kind: 'pty', preset, projectRoot: root, title: 't' }, { actor: 'user' });
  const adapter = factory.last();
  const keys: string[] = [];
  Object.assign(adapter, { sendRaw: async (d: string) => void keys.push(d) });
  const out = (text: string) => adapter.emit({ type: 'output', stream: 'stdout', text });
  return { manager, events, audit, adapter, keys, out, id: s.id, status: () => manager.get(s.id)?.status };
}

describe('agy’s trust screen', () => {
  it('opens an ask: nothing the Jarbas types reaches it, only the user’s Enter in the terminal', async () => {
    const t = await setup();
    t.out(TRUST);
    expect(t.status()).toBe('waiting_user');
    for (const actor of ['brain', 'user'] as const) await expect(t.manager.send(t.id, 'oi', actor)).rejects.toThrow();
    await expect(t.manager.sendKeys(t.id, '\r', 'brain')).rejects.toThrow();
    expect(t.adapter.sent).toEqual([]);
    await t.manager.sendKeys(t.id, '\u001b[B', 'user'); // moving in the menu answers nothing
    expect(t.status()).toBe('waiting_user');
    await t.manager.sendKeys(t.id, '\r', 'user');
    expect(t.status()).toBe('running');
    // answered, but no ready screen yet: still nothing is typed
    await expect(t.manager.send(t.id, 'oi', 'brain')).rejects.toThrow(/pronta/);
    t.out(READY);
    await t.manager.send(t.id, 'oi', 'brain');
    expect(t.adapter.sent).toEqual(['oi']);
  });

  it('split across chunks, even inside an escape code, and redrawn', async () => {
    const t = await setup();
    for (let i = 0; i < TRUST.length; i += 7) t.out(TRUST.slice(i, i + 7));
    t.out(TRUST);
    expect(t.status()).toBe('waiting_user');
    await t.manager.sendKeys(t.id, '\r', 'user');
    expect(t.status()).toBe('running');
    expect(t.adapter.sent).toEqual([]);
  });

  it('cursor moves between the words', async () => {
    const t = await setup();
    t.out('Do\u001b[1Cyou\u001b[1Ctrust\u001b[1Cthe\u001b[1Ccontents');
    expect(t.status()).toBe('waiting_user');
  });

  it('text sent before the first screen waits for the ready one', async () => {
    const t = await setup({ agyReadyWaitMs: 5_000 });
    const sent = t.manager.send(t.id, 'roda os testes', 'user');
    await new Promise((r) => setTimeout(r, 20));
    expect(t.adapter.sent).toEqual([]);
    t.out(READY);
    await sent;
    expect(t.adapter.sent).toEqual(['roda os testes']);
  });

  it('text queued before the trust screen appears never slips in', async () => {
    const t = await setup({ agyReadyWaitMs: 5_000 });
    const sent = t.manager.send(t.id, 'y', 'brain');
    t.out(TRUST);
    await expect(sent).rejects.toThrow();
    expect(t.adapter.sent).toEqual([]);
  });

  it('no ready screen in time: nothing is typed, and it is audited', async () => {
    const t = await setup();
    t.out('some other screen');
    await expect(t.manager.send(t.id, 'oi', 'user')).rejects.toThrow(/pronta/);
    expect(t.adapter.sent).toEqual([]);
    expect(JSON.stringify(t.audit.list())).toContain('agy_not_ready');
  });

  it('once ready, those words in the output are only words', async () => {
    const t = await setup();
    t.out(READY);
    t.out('Do you trust the contents of this project?');
    expect(t.status()).toBe('running');
    await t.manager.send(t.id, 'oi', 'user');
  });

  it('other sessions are not held', async () => {
    const t = await setup({}, 'shell');
    await t.manager.send(t.id, 'oi', 'user');
    expect(t.adapter.sent).toEqual(['oi']);
  });

  it('the notice for a session is written when it opens', async () => {
    const t = await setup({ openNotice: (info) => (info.preset === 'antigravity' ? 'aviso do projeto' : undefined) });
    expect(JSON.stringify(t.events.forSession(t.id))).toContain('aviso');
  });
});

describe('a refusal in agy’s own prompt', () => {
  const asked = async () => {
    const t = await setup();
    t.out(READY);
    const r = await t.manager.hookPreToolUse(t.id, { tool_name: 'Bash', tool_input: { command: 'rm -rf x' }, tool_use_id: 'c1', hook_event_name: 'PreToolUse', cwd: root });
    expect(r.decision).toBe('ask');
    expect(t.status()).toBe('waiting_user');
    return t;
  };

  it.each(['\r', 'n', '\u001b', '2'])('the user’s key %j ends the wait', async (key) => {
    const t = await asked();
    await t.manager.sendKeys(t.id, key, 'user');
    expect(t.status()).toBe('running');
  });

  it('with no key seen, Stop or the call’s own failure ends it', async () => {
    for (const end of ['stop', 'failure'] as const) {
      const t = await asked();
      if (end === 'stop') t.manager.hookStop(t.id, { hook_event_name: 'Stop' });
      else t.manager.hookPostToolUseFailure(t.id, { tool_name: 'Bash', tool_input: {}, tool_use_id: 'c1', hook_event_name: 'PostToolUseFailure' });
      expect(t.status()).toBe('running');
      await t.manager.send(t.id, 'oi', 'brain');
    }
  });
});
