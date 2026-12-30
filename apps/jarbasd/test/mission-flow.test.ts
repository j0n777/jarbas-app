import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PermissionCard } from '@jarbas/protocol';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { connect, type TestClient } from './helpers/client';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();

/** The whole path with a scripted reviewer: a signed hook request in, the decision out. */
async function boot(preset: 'codex' | 'claude' | 'antigravity' | 'opencode', verdict: (state: string) => string) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-missao-')));
  dirs.push(base);
  const project = path.join(base, 'proj');
  fs.mkdirSync(project);
  const states: string[] = [];
  const mission = async (state: string) => {
    states.push(state);
    return verdict(state);
  };
  const d = await startDaemon({
    dataDir: path.join(base, 'data'),
    factories: { pty: new FakeAdapterFactory() },
    brain: { createProvider: () => { throw new Error('unused'); }, mission } as never,
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  await ctl.request({ type: 'register_project', root: project, name: 'loja' });
  const s = await d.manager.spawn({ kind: 'pty', preset, projectRoot: project, title: 'loja' }, { actor: 'user' });
  const token = d.hooks.issue(s.id);
  // agy’s idle screen: before it, nothing is typed into an agy session
  if (preset === 'antigravity') {
    const live = (d as unknown as { manager: { live: Map<string, { adapter: { emit(e: unknown): void } }> } }).manager.live;
    live.get(s.id)!.adapter.emit({ type: 'output', stream: 'stdout', text: '? for shortcuts' });
  }
  let calls = 0;
  const ask = async (command: string, cwd = project): Promise<{ decision: string }> => {
    if (preset === 'opencode') {
      return d.manager.hookPreToolUse(s.id, { tool_name: 'Bash', tool_input: { command }, hook_event_name: 'PreToolUse', tool_use_id: `per_${calls++}`, cwd });
    }
    const event = preset === 'codex' ? 'PermissionRequest' : 'PreToolUse';
    const body = JSON.stringify({ sessionId: s.id, payload: { tool_name: 'Bash', tool_input: { command }, hook_event_name: event, cwd } });
    const nonce = randomBytes(16).toString('hex');
    const res = await fetch(`http://127.0.0.1:${d.port}/v1/hooks/${preset === 'codex' ? 'permission-request' : 'pre-tool-use'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-jarbas-session': s.id, 'x-jarbas-nonce': nonce, 'x-jarbas-auth': hmac(hmac(token, 'jarbas-hook-req'), `${nonce}\n${body}`).toString('hex') },
      body,
    });
    return (await res.json()) as { decision: string };
  };
  const card = async () =>
    vi.waitFor(async () => {
      const [c] = (await ctl.request({ type: 'list_permission_cards' })) as PermissionCard[];
      if (!c) throw new Error('no card');
      return c;
    });
  return { d, ctl, s, project, ask, card, states };
}

describe.each(['codex', 'claude', 'antigravity', 'opencode'] as const)('aprovação por missão, %s', (preset) => {
  it('off: a card, and the reviewer is never called', async () => {
    const t = await boot(preset, () => '{"serve":"sim"}');
    await t.d.manager.send(t.s.id, 'roda os testes', 'user');
    const p = t.ask('pnpm test');
    const c = await t.card();
    await t.ctl.request({ type: 'answer_permission_card', requestId: c.id, decision: 'deny' });
    expect((await p).decision).toBe('deny');
    expect(t.states).toHaveLength(0);
  });

  it('on: what serves the mission runs alone, the destructive waits for the click, and both are counted', async () => {
    const t = await boot(preset, () => '{"serve":"sim"}');
    const state = await t.ctl.request({ type: 'set_mission_approval', projectRoot: t.project, enabled: true });
    expect(state).toMatchObject({ mission: [expect.any(String)] });
    await t.d.manager.send(t.s.id, 'roda os testes', 'user');
    expect((await t.ask('pnpm test')).decision).toBe('allow');
    expect(t.states[0]).toContain('roda os testes');
    const p = t.ask('rm -rf src');
    const c = await t.card();
    expect(c.risk?.kind).toBe('destructive');
    expect(t.states).toHaveLength(1);
    await t.ctl.request({ type: 'answer_permission_card', requestId: c.id, decision: 'deny' });
    expect((await p).decision).toBe('deny');
    expect(await t.ctl.request({ type: 'get_autonomy' })).toMatchObject({ missionCounts: { [t.s.id]: { approved: 1, asked: 1 } } });
  });

  it('on, but the reviewer doubts: a card', async () => {
    const t = await boot(preset, () => '{"serve":"incerto"}');
    await t.ctl.request({ type: 'set_mission_approval', projectRoot: t.project, enabled: true });
    await t.d.manager.send(t.s.id, 'roda os testes', 'user');
    const p = t.ask('pnpm test');
    await t.ctl.request({ type: 'answer_permission_card', requestId: (await t.card()).id, decision: 'once' });
    expect((await p).decision).toBe('allow');
  });
});

describe('codex', () => {
  it('a command in another folder goes to a card without a review', async () => {
    const t = await boot('codex', () => '{"serve":"sim"}');
    await t.ctl.request({ type: 'set_mission_approval', projectRoot: t.project, enabled: true });
    await t.d.manager.send(t.s.id, 'roda os testes', 'user');
    const p = t.ask('pnpm test', os.tmpdir());
    await t.ctl.request({ type: 'answer_permission_card', requestId: (await t.card()).id, decision: 'deny' });
    expect((await p).decision).toBe('deny');
    expect(t.states).toHaveLength(0);
  });

  it('nothing is typed over the hook review screen', async () => {
    const t = await boot('codex', () => '{"serve":"sim"}');
    const adapter = (t.d as unknown as { manager: { live: Map<string, { adapter: { emit(e: unknown): void } }> } }).manager.live.get(t.s.id)!.adapter;
    adapter.emit({ type: 'output', stream: 'stdout', text: '\u001b[1mHooks\u001b[3Cneed review\u001b[0m' });
    expect(t.d.manager.get(t.s.id)?.status).toBe('waiting_user');
    await expect(t.d.manager.send(t.s.id, 'oi', 'brain')).rejects.toThrow();
    await t.d.manager.sendKeys(t.s.id, '\r', 'user');
    expect(t.d.manager.get(t.s.id)?.status).toBe('running');
  });
});

describe('claude', () => {
  it('after a line that may change folder, the folder Claude reports counts only once that line is over', async () => {
    const t = await boot('claude', () => '{"serve":"sim"}');
    await t.ctl.request({ type: 'set_mission_approval', projectRoot: t.project, enabled: true });
    await t.d.manager.send(t.s.id, 'roda os testes', 'user');
    const run = (id: string, command: string, cwd = t.project) =>
      t.d.manager.hookPreToolUse(t.s.id, { tool_name: 'Bash', tool_input: { command }, tool_use_id: id, hook_event_name: 'PreToolUse', cwd });
    const answer = async (decision: 'once' | 'deny') => t.ctl.request({ type: 'answer_permission_card', requestId: (await t.card()).id, decision });
    const loop = run('t1', 'for f in *; do cat $f; done');
    await answer('once');
    expect((await loop).decision).toBe('allow');
    const early = run('t2', 'pnpm test');
    await answer('deny');
    expect((await early).decision).toBe('deny');
    t.d.manager.hookPostToolUse(t.s.id, { tool_name: 'Bash', tool_input: {}, tool_use_id: 't1', hook_event_name: 'PostToolUse' });
    expect((await run('t3', 'pnpm test')).decision).toBe('allow');
    const elsewhere = run('t4', 'pnpm test', os.tmpdir());
    await answer('deny');
    expect((await elsewhere).decision).toBe('deny');
  });
});

describe('antigravity (agy)', () => {
  const on = async () => {
    const t = await boot('antigravity', () => '{"serve":"sim"}');
    await t.ctl.request({ type: 'set_mission_approval', projectRoot: t.project, enabled: true });
    await t.d.manager.send(t.s.id, 'roda os testes', 'user');
    return t;
  };

  it('a command in another folder, or one PowerShell reads differently, goes to a card without a review', async () => {
    const t = await on();
    for (const [command, cwd] of [['pnpm test', os.tmpdir()], ['pnpm te^st', t.project]] as const) {
      const p = t.ask(command, cwd);
      await t.ctl.request({ type: 'answer_permission_card', requestId: (await t.card()).id, decision: 'deny' });
      expect((await p).decision).toBe('deny');
    }
    expect(t.states).toHaveLength(0);
  });

  it('after a line that may change folder, later lines stay with the user (agy reports the session folder, not the shell’s)', async () => {
    const t = await on();
    for (const command of ['cd sub', 'pnpm test']) {
      const p = t.ask(command);
      await t.ctl.request({ type: 'answer_permission_card', requestId: (await t.card()).id, decision: 'deny' });
      expect((await p).decision).toBe('deny');
    }
  });

  it('the card names Gemini (Antigravity), also in the audit', async () => {
    const t = await on();
    const p = t.ask('rm -rf src');
    const c = await t.card();
    expect(c.spoken?.agent).toBe('antigravity');
    await t.ctl.request({ type: 'answer_permission_card', requestId: c.id, decision: 'deny' });
    await p;
    expect(JSON.stringify(t.d.audit.list())).toContain('Gemini (Antigravity)');
  });

  it('a card nobody answers leaves agy’s own prompt: the key that answers it, or Stop, ends the wait', async () => {
    for (const end of ['key', 'stop'] as const) {
      const t = await on();
      // no control client: there is nobody to answer a card
      t.ctl.close();
      await vi.waitFor(async () => expect((await t.ask('rm -rf src')).decision).toBe('ask'));
      expect(t.d.manager.get(t.s.id)?.status).toBe('waiting_user');
      await expect(t.d.manager.send(t.s.id, 'oi', 'brain')).rejects.toThrow();
      if (end === 'key') await t.d.manager.sendKeys(t.s.id, '\r', 'user');
      else t.d.manager.hookStop(t.s.id, { hook_event_name: 'Stop' });
      expect(t.d.manager.get(t.s.id)?.status).toBe('running');
    }
  });

  it('a project with its own agy hooks: the session says mission approval is off there', async () => {
    const t = await boot('antigravity', () => '{"serve":"sim"}');
    await t.ctl.request({ type: 'set_mission_approval', projectRoot: t.project, enabled: true });
    fs.mkdirSync(path.join(t.project, '.agents'));
    fs.writeFileSync(path.join(t.project, '.agents', 'hooks.json'), '{}');
    const s = await t.d.manager.spawn({ kind: 'pty', preset: 'antigravity', projectRoot: t.project, title: 'outra' }, { actor: 'user' });
    const events = (t.d.manager as unknown as { deps: { events: { forSession(id: string): unknown } } }).deps.events.forSession(s.id);
    expect(JSON.stringify(events)).toContain('hooks próprios do agy');
  });
});

describe('opencode', () => {
  it('a folder-changing line changes nothing for the next one (every command starts in its own folder)', async () => {
    const t = await boot('opencode', () => '{"serve":"sim"}');
    await t.ctl.request({ type: 'set_mission_approval', projectRoot: t.project, enabled: true });
    await t.d.manager.send(t.s.id, 'roda os testes', 'user');
    const p = t.ask('cd ..');
    await t.ctl.request({ type: 'answer_permission_card', requestId: (await t.card()).id, decision: 'deny' });
    await p;
    expect((await t.ask('pnpm test')).decision).toBe('allow');
  });

  it('the card is spoken like the others, naming OpenCode, and a destructive one needs more than a yes', async () => {
    const t = await boot('opencode', () => '{"serve":"sim"}');
    const p = t.ask('rm -rf src');
    const c = await t.card();
    expect(c.spoken).toMatchObject({ agent: 'opencode', voice: 'click' });
    await t.ctl.request({ type: 'answer_permission_card', requestId: c.id, decision: 'deny' });
    expect((await p).decision).toBe('deny');
    expect(JSON.stringify(t.d.audit.list())).toContain('OpenCode');
  });

  it('answered in the terminal: the card closes and the ask ends', async () => {
    const t = await boot('opencode', () => '{"serve":"sim"}');
    const answered = new AbortController();
    const payload = { tool_name: 'Bash', tool_input: { command: 'rm -rf src' }, hook_event_name: 'PreToolUse' as const, tool_use_id: 'per_x', cwd: t.project };
    const p = t.d.manager.hookPreToolUse(t.s.id, payload, answered.signal);
    await t.card();
    answered.abort();
    expect((await p).decision).toBe('ask');
    expect(await t.ctl.request({ type: 'list_permission_cards' })).toEqual([]);
    t.d.manager.hookPostToolUseFailure(t.s.id, { ...payload, hook_event_name: 'PostToolUseFailure' });
    expect(t.d.manager.hasOpenAsks(t.s.id)).toBe(false);
  });
});
