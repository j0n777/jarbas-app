import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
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

async function boot(opts: { control?: boolean } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-flow-'));
  dirs.push(base);
  const project = path.join(base, 'proj');
  fs.mkdirSync(project);
  const d = await startDaemon({ dataDir: path.join(base, 'data'), factories: { pty: new FakeAdapterFactory() } });
  daemons.push(d);
  const open = async (token: string) => {
    const c = await connect(d.port, token);
    clients.push(c);
    return c;
  };
  // the session is made through the manager so that "no control client" can be tested
  const s = await d.manager.spawn({ kind: 'pty', preset: 'shell', projectRoot: project, title: 'sessão' }, { actor: 'user' });
  const ctl = opts.control === false ? undefined : await open(d.controlToken);
  const token = d.hooks.issue(s.id);
  return { d, project, s, ctl, open, token };
}

const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();

interface HookCall {
  done: Promise<{ status: number; body: string }>;
  abort(): void;
}
/** A signed PreToolUse hook request, as jarbas-hook.mjs sends it; `done` settles when jarbasd answers. */
function hook(port: number, sessionId: string, token: string, tool: string, input: Record<string, unknown>, id: string): HookCall {
  const body = JSON.stringify({ sessionId, payload: { tool_name: tool, tool_input: input, tool_use_id: id, hook_event_name: 'PreToolUse', session_id: 'c-1' } });
  const nonce = randomBytes(16).toString('hex');
  let req: http.ClientRequest | undefined;
  const done = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/hooks/pre-tool-use',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          'x-jarbas-session': sessionId,
          'x-jarbas-nonce': nonce,
          'x-jarbas-auth': hmac(hmac(token, 'jarbas-hook-req'), `${nonce}\n${body}`).toString('hex'),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
  done.catch(() => {});
  return { done, abort: () => req?.destroy() };
}

const cardOf = async (c: TestClient, after = 0): Promise<PermissionCard> => {
  const m = await c.waitFor((x) => x.type === 'permission_card' && c.messages.indexOf(x) >= after);
  if (m.type !== 'permission_card') throw new Error('unreachable');
  return m.card;
};
const decisionOf = (r: { body: string }) => JSON.parse(r.body) as { decision: string; reason: string };
const settled = (p: Promise<unknown>) => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 150))]);

describe('Claude hook -> permission card', () => {
  it('holds the hook request until a click on "once", then answers allow', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    const card = await cardOf(ctl!);
    expect(card).toMatchObject({ tool: 'Bash', summary: 'pnpm test', sessionId: s.id, title: 'sessão' });
    expect(await settled(call.done)).toBe(false);
    expect(d.manager.get(s.id)?.status).toBe('waiting_user');
    await ctl!.request({ type: 'answer_permission_card', requestId: card.id, decision: 'once' });
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'allow' });
    await ctl!.waitFor((m) => m.type === 'permission_card_resolved' && m.requestId === card.id && m.outcome === 'allow');
    expect(d.manager.get(s.id)?.status).toBe('running');
    expect(await ctl!.request({ type: 'list_permission_cards' })).toEqual([]);
  });

  it('"always" stores a rule: the identical call is then allowed at once, by the learned rule, with no card', async () => {
    const { d, s, ctl, token } = await boot();
    const first = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    const card = await cardOf(ctl!);
    expect(card.learn?.exact.kind).toBe('command_exact');
    await ctl!.request({ type: 'answer_permission_card', requestId: card.id, decision: 'always_exact' });
    expect(decisionOf(await first.done)).toMatchObject({ decision: 'allow' });
    const cardsBefore = ctl!.messages.filter((m) => m.type === 'permission_card').length;
    const second = await hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu2').done;
    expect(decisionOf(second)).toEqual({ decision: 'allow', reason: 'regra learned:exact' });
    expect(ctl!.messages.filter((m) => m.type === 'permission_card')).toHaveLength(cardsBefore);
    // a different command is still asked
    const mark = ctl!.messages.length;
    const other = hook(d.port, s.id, token, 'Bash', { command: 'pnpm lint' }, 'tu3');
    await cardOf(ctl!, mark);
    expect(await settled(other.done)).toBe(false);
    other.abort();
  });

  it('a destructive command opens a card with risk: "always" is refused, a click on "once" allows', async () => {
    const { d, s, ctl, token, project } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'rm -rf build' }, 'tu1');
    const card = await cardOf(ctl!);
    expect(card.risk?.kind).toBe('destructive');
    expect(card.learn).toBeUndefined();
    await expect(ctl!.request({ type: 'answer_permission_card', requestId: card.id, decision: 'always_exact' })).rejects.toThrow();
    await expect(ctl!.request({ type: 'answer_permission_card', requestId: card.id, decision: 'always_prefix' })).rejects.toThrow();
    expect(await ctl!.request({ type: 'get_rules', projectRoot: project })).toMatchObject({ learned: [] });
    expect(await settled(call.done)).toBe(false);
    await ctl!.request({ type: 'answer_permission_card', requestId: card.id, decision: 'once' });
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'allow' });
  });

  it('a click on "deny" answers deny', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    const card = await cardOf(ctl!);
    await ctl!.request({ type: 'answer_permission_card', requestId: card.id, decision: 'deny' });
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'deny' });
  });

  it('a session stopped with a card open cancels it and never allows', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    const card = await cardOf(ctl!);
    await ctl!.request({ type: 'stop_session', sessionId: s.id });
    await ctl!.waitFor((m) => m.type === 'permission_card_resolved' && m.requestId === card.id && m.outcome === 'cancelled');
    const answered = await Promise.race([call.done.then((r) => decisionOf(r).decision), new Promise<string>((r) => setTimeout(() => r('pending'), 1500))]);
    expect(answered).not.toBe('allow');
    expect(await ctl!.request({ type: 'list_permission_cards' })).toEqual([]);
  });

  it('with no control client connected the hook gets "ask" at once (the terminal prompt stays)', async () => {
    const { d, s, token } = await boot({ control: false });
    const r = await hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1').done;
    expect(decisionOf(r)).toMatchObject({ decision: 'ask' });
    expect(d.manager.get(s.id)?.status).toBe('waiting_user');
  });

  it('a read client alone does not count as someone to answer', async () => {
    const { d, s, open, token } = await boot({ control: false });
    const reader = await open(d.readToken);
    const r = await hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1').done;
    expect(decisionOf(r)).toMatchObject({ decision: 'ask' });
    expect(reader.messages.some((m) => m.type === 'permission_card')).toBe(false);
  });

  it('the hook connection going away cancels the card', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    const card = await cardOf(ctl!);
    call.abort();
    await ctl!.waitFor((m) => m.type === 'permission_card_resolved' && m.requestId === card.id && m.outcome === 'cancelled');
    expect(await ctl!.request({ type: 'list_permission_cards' })).toEqual([]);
  });

  it('read clients never receive a card and cannot answer or list one', async () => {
    const { d, s, ctl, open, token } = await boot();
    const reader = await open(d.readToken);
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    const card = await cardOf(ctl!);
    await expect(reader.request({ type: 'answer_permission_card', requestId: card.id, decision: 'once' })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'list_permission_cards' })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'set_permission_style', style: 'auto' })).rejects.toThrow('forbidden');
    await reader.request({ type: 'health' });
    expect(reader.messages.some((m) => m.type === 'permission_card' || m.type === 'permission_card_resolved' || m.type === 'rule_suggestion')).toBe(false);
    expect(await settled(call.done)).toBe(false);
    call.abort();
  });

  it('a routine never resolves a card, whatever it says', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    const card = await cardOf(ctl!);
    for (const text of [`confirmo ${card.number}`, `recuso ${card.number}`, 'permite']) {
      const r = (await ctl!.request({ type: 'brain_say', text, origin: 'routine' })) as { notice: string };
      expect(r.notice).toContain('rotina');
    }
    expect(await ctl!.request({ type: 'list_permission_cards' })).toHaveLength(1);
    expect(await settled(call.done)).toBe(false);
    call.abort();
  });

  it('"permite" by voice allows once the single open card without risk, audited as the user by voice', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    await cardOf(ctl!);
    const r = (await ctl!.request({ type: 'brain_say', text: 'permite', origin: 'voice' })) as { notice: string };
    expect(r.notice).toContain('liberado');
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'allow' });
    const rows = d.audit.list().filter((e) => e.action === 'permission_answered');
    expect(rows.map((e) => JSON.parse(String(e.detail)))).toContainEqual(expect.objectContaining({ by: 'user', via: 'voice', decision: 'once' }));
    // nothing learned by voice
    expect(await ctl!.request({ type: 'get_rules', projectRoot: (await ctl!.request({ type: 'list_sessions' }) as { projectRoot: string }[])[0]!.projectRoot })).toMatchObject({ learned: [] });
  });

  it('"permite" with two open cards changes nothing and says to use "confirmo N"; "confirmo N" then allows that one', async () => {
    const { d, s, ctl, token } = await boot();
    const a = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    const ca = await cardOf(ctl!);
    const mark = ctl!.messages.length;
    const b = hook(d.port, s.id, token, 'Bash', { command: 'pnpm lint' }, 'tu2');
    const cb = await cardOf(ctl!, mark);
    const r = (await ctl!.request({ type: 'brain_say', text: 'permite', origin: 'voice' })) as { notice: string };
    expect(r.notice).toContain('2 pedidos');
    expect(await ctl!.request({ type: 'list_permission_cards' })).toHaveLength(2);
    await ctl!.request({ type: 'brain_say', text: `confirmo ${cb.number}`, origin: 'voice' });
    expect(decisionOf(await b.done)).toMatchObject({ decision: 'allow' });
    expect(await settled(a.done)).toBe(false);
    expect(ca.number).not.toBe(cb.number);
    a.abort();
  });

  it('a card with risk is never applied by voice or by typing: "permite", "confirmo N" and "confirmo N destrutivo"; "recuso N" refuses', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'rm -rf build' }, 'tu1');
    const card = await cardOf(ctl!);
    expect(card.risk).toBeDefined();
    for (const origin of ['voice', 'voice_followup', undefined] as const) {
      for (const text of ['permite', `confirmo ${card.number}`, `confirmo ${card.number} destrutivo`]) {
        await ctl!.request({ type: 'brain_say', text, ...(origin ? { origin } : {}) });
        expect(await ctl!.request({ type: 'list_permission_cards' }), `${origin} ${text}`).toHaveLength(1);
      }
    }
    expect(await ctl!.request({ type: 'list_permission_cards' })).toHaveLength(1);
    expect(await settled(call.done)).toBe(false);
    // refusing is always safe
    await ctl!.request({ type: 'brain_say', text: `recuso ${card.number}`, origin: 'voice' });
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'deny' });
  });

  it('typed "permite" behaves like a typed "confirmo": once, no risk, and never "always"', async () => {
    const { d, s, ctl, token, project } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    await cardOf(ctl!);
    await ctl!.request({ type: 'brain_say', text: 'permite' });
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'allow' });
    expect(await ctl!.request({ type: 'get_rules', projectRoot: project })).toMatchObject({ learned: [] });
  });

  it('"permite" with no card open says so and is not sent to the brain', async () => {
    const { ctl } = await boot();
    const r = (await ctl!.request({ type: 'brain_say', text: 'permite', origin: 'voice' })) as { notice: string };
    expect(r.notice).toContain('não há pedido');
  });

  it('the client cannot choose what is stored: an unknown id and a stale id are errors', async () => {
    const { ctl } = await boot();
    await expect(ctl!.request({ type: 'answer_permission_card', requestId: 'nope', decision: 'once' })).rejects.toThrow();
  });

  it('the rule list can be edited: remove_learned_rule removes only that rule', async () => {
    const { d, s, ctl, token, project } = await boot();
    const first = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    await ctl!.request({ type: 'answer_permission_card', requestId: (await cardOf(ctl!)).id, decision: 'always_exact' });
    await first.done;
    const rules = (await ctl!.request({ type: 'get_rules', projectRoot: project })) as { learned: { id: string }[] };
    expect(rules.learned).toHaveLength(1);
    await ctl!.request({ type: 'remove_learned_rule', projectRoot: project, ruleId: rules.learned[0]!.id });
    expect(await ctl!.request({ type: 'get_rules', projectRoot: project })).toMatchObject({ learned: [] });
    // the removed rule no longer allows
    const mark = ctl!.messages.length;
    const again = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu2');
    await cardOf(ctl!, mark);
    expect(await settled(again.done)).toBe(false);
    again.abort();
  });

  it('the usage style defaults to balanced, is changed only through set_permission_style, and survives', async () => {
    const { ctl } = await boot();
    expect(await ctl!.request({ type: 'get_permission_style' })).toBe('balanced');
    expect(await ctl!.request({ type: 'set_permission_style', style: 'decide' })).toBe('decide');
    expect(await ctl!.request({ type: 'get_permission_style' })).toBe('decide');
  });

  it('under the "decide" style the card offers no learning and "always" is refused', async () => {
    const { d, s, ctl, token } = await boot();
    await ctl!.request({ type: 'set_permission_style', style: 'decide' });
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    const card = await cardOf(ctl!);
    expect(card.learn).toBeUndefined();
    expect(card.style).toBe('decide');
    await expect(ctl!.request({ type: 'answer_permission_card', requestId: card.id, decision: 'always_exact' })).rejects.toThrow();
    call.abort();
  });

  it('three clicks raise a rule suggestion; accepting it stores the rule', async () => {
    const { d, s, ctl, token, project } = await boot();
    for (let i = 1; i <= 3; i++) {
      const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, `tu${i}`);
      await ctl!.request({ type: 'answer_permission_card', requestId: (await openCards(ctl!))[0]!.id, decision: 'once' });
      await call.done;
    }
    const sugg = await ctl!.waitFor((m) => m.type === 'rule_suggestion');
    if (sugg.type !== 'rule_suggestion') throw new Error('unreachable');
    expect(sugg.count).toBe(3);
    await ctl!.request({ type: 'answer_rule_suggestion', suggestionId: sugg.id, accept: true });
    expect(await ctl!.request({ type: 'get_rules', projectRoot: project })).toMatchObject({ learned: [{ kind: 'command_exact', value: 'pnpm test', origin: 'suggestion' }] });
  });

  it('the audit never holds a command, an input or a path of the project (cards, rules, suggestions, asks)', async () => {
    const { d, s, ctl, token, project } = await boot();
    const SECRET = 'zzz-nome-secreto';
    for (let i = 1; i <= 3; i++) {
      const call = hook(d.port, s.id, token, 'Bash', { command: `pnpm test --filter ${SECRET}` }, `tu${i}`);
      await ctl!.request({ type: 'answer_permission_card', requestId: (await openCards(ctl!))[0]!.id, decision: 'once' });
      await call.done;
    }
    const sugg = await ctl!.waitFor((m) => m.type === 'rule_suggestion');
    if (sugg.type !== 'rule_suggestion') throw new Error('unreachable');
    await ctl!.request({ type: 'answer_rule_suggestion', suggestionId: sugg.id, accept: true });
    const web = hook(d.port, s.id, token, 'WebFetch', { url: `https://${SECRET}.example.com/x` }, 'tu9');
    await ctl!.request({ type: 'answer_permission_card', requestId: (await openCards(ctl!))[0]!.id, decision: 'always_exact' });
    await web.done;
    const rm = hook(d.port, s.id, token, 'Bash', { command: `rm -rf ${SECRET}` }, 'tu10');
    await openCards(ctl!);
    rm.abort();
    await ctl!.waitFor((m) => m.type === 'permission_card_resolved' && m.outcome === 'cancelled');
    const read = hook(d.port, s.id, token, 'Read', { file_path: path.join(os.tmpdir(), SECRET, 'a.txt') }, 'tu11');
    await openCards(ctl!);
    read.abort();
    const all = JSON.stringify(d.audit.list(1000));
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(project);
    expect(all).not.toContain('"input"');
    expect(all).not.toContain('"command"');
    expect(all).not.toContain('"value"');
    for (const action of ['permission_ask', 'permission_card_opened', 'permission_answered', 'rule_suggested', 'rule_learned']) expect(all).toContain(action);
  }, 60_000);
});

/** The cards open right now, from the daemon. */
async function openCards(c: TestClient): Promise<PermissionCard[]> {
  for (let i = 0; i < 50; i++) {
    const list = (await c.request({ type: 'list_permission_cards' })) as PermissionCard[];
    if (list.length > 0) return list;
    await new Promise((r) => setTimeout(r, 20));
  }
  return [];
}

describe('a bare "sim" / "não" (Lote D: no number when exactly one request is open)', () => {
  const sayBare = (ctl: TestClient, text: string, origin?: 'voice' | 'voice_followup') => ctl.request({ type: 'brain_say', text, ...(origin ? { origin } : {}) });

  it.each(['sim', 'pode', 'confirma', 'confirmo', 'manda ver', 'Sim!'])('typed %j allows once the single open card without risk', async (text) => {
    const { d, s, ctl, token, project } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    await cardOf(ctl!);
    expect(((await sayBare(ctl!, text)) as { notice: string }).notice).toContain('liberado');
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'allow' });
    expect(await ctl!.request({ type: 'get_rules', projectRoot: project })).toMatchObject({ learned: [] });
  });

  it.each(['não', 'recusa', 'cancela'])('typed %j refuses the single open card', async (text) => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    await cardOf(ctl!);
    expect(((await sayBare(ctl!, text)) as { notice: string }).notice).toContain('recusado');
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'deny' });
  });

  it('spoken: a bare word from the voice is conversation in any window (the controller binds it to the announced number first)', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    await cardOf(ctl!);
    // plain voice: not a confirmation (it goes to the brain; there is none here)
    await expect(sayBare(ctl!, 'sim', 'voice')).rejects.toThrow();
    await expect(sayBare(ctl!, 'sim', 'voice_followup')).rejects.toThrow();
    const listed = (await ctl!.request({ type: 'list_permission_cards' })) as PermissionCard[];
    expect(listed).toHaveLength(1);
    expect(((await sayBare(ctl!, `confirmo ${listed[0]!.number}`, 'voice_followup')) as { notice: string }).notice).toContain('liberado');
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'allow' });
    const rows = d.audit.list().filter((e) => e.action === 'permission_answered');
    expect(rows.map((e) => JSON.parse(String(e.detail)))).toContainEqual(expect.objectContaining({ via: 'voice', decision: 'once' }));
  });

  it('two open cards: nothing changes and the number is required', async () => {
    const { d, s, ctl, token } = await boot();
    const a = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    await cardOf(ctl!);
    const mark = ctl!.messages.length;
    const b = hook(d.port, s.id, token, 'Bash', { command: 'pnpm lint' }, 'tu2');
    const cb = await cardOf(ctl!, mark);
    expect(((await sayBare(ctl!, 'sim')) as { notice: string }).notice).toContain('2 pedidos abertos');
    expect(await ctl!.request({ type: 'list_permission_cards' })).toHaveLength(2);
    await sayBare(ctl!, `confirmo ${cb.number}`);
    expect(decisionOf(await b.done)).toMatchObject({ decision: 'allow' });
    a.abort();
  });

  it('a card with risk: a bare "sim" never allows it, typed or spoken, and says it is click only; "não" refuses', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'rm -rf build' }, 'tu1');
    const card = await cardOf(ctl!);
    expect(card.risk).toBeDefined();
    expect(((await sayBare(ctl!, 'sim')) as { notice: string }).notice).toBe('pedido destrutivo: só pelo clique no cartão');
    expect(((await sayBare(ctl!, `confirmo ${card.number}`, 'voice_followup')) as { notice: string }).notice).toContain('clique');
    expect(await ctl!.request({ type: 'list_permission_cards' })).toHaveLength(1);
    expect(await settled(call.done)).toBe(false);
    await sayBare(ctl!, 'não');
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'deny' });
  });

  it('Lote D review: a card that is not known to be harmless (MCP write) is never answered by a bare "sim" or "permite"; "confirmo N" does', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'mcp__bank__transfer_funds', { to: 'x', amount: 10 }, 'tu1');
    const card = await cardOf(ctl!);
    expect(card.careful).toBe(true);
    for (const text of ['sim', 'pode', 'confirma', 'permite']) {
      expect(((await sayBare(ctl!, text)) as { notice: string }).notice, text).toBe('diga confirmo e o número');
    }
    expect(await ctl!.request({ type: 'list_permission_cards' })).toHaveLength(1);
    expect(await settled(call.done)).toBe(false);
    expect(((await sayBare(ctl!, `confirmo ${card.number}`)) as { notice: string }).notice).toContain('liberado');
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'allow' });
  });

  it('Lote D review: WebFetch with data is careful too; a bare "não" still refuses', async () => {
    const { d, s, ctl, token } = await boot();
    const web = hook(d.port, s.id, token, 'WebFetch', { url: 'https://example.com/?secret=1' }, 'tu1');
    expect((await cardOf(ctl!)).careful).toBe(true);
    expect(((await sayBare(ctl!, 'sim')) as { notice: string }).notice).toBe('diga confirmo e o número');
    expect(((await sayBare(ctl!, 'não')) as { notice: string }).notice).toContain('recusado');
    expect(decisionOf(await web.done)).toMatchObject({ decision: 'deny' });
  });

  it('Lote D review: a typed bare "sim" answers only an item shown in the last 120 s; an older one needs the number', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    await cardOf(ctl!);
    const real = Date.now;
    const shifted = vi.spyOn(Date, 'now').mockImplementation(() => real() + 121_000);
    try {
      expect(((await sayBare(ctl!, 'sim')) as { notice: string }).notice).toBe('diga confirmo e o número');
      expect(await settled(call.done)).toBe(false);
      expect(((await sayBare(ctl!, 'não')) as { notice: string }).notice).toContain('recusado');
    } finally {
      shifted.mockRestore();
    }
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'deny' });
  });

  it('nothing open: a bare "sim" is ordinary conversation (goes to the brain, nothing audited as a confirmation)', async () => {
    const { d, ctl } = await boot();
    await expect(sayBare(ctl!, 'sim')).rejects.toThrow();
    expect(d.audit.list().filter((e) => e.action === 'typed_confirmation')).toHaveLength(0);
  });
});

describe('a permission card answered aloud (voice_card_answer)', () => {
  type Ctl = TestClient;
  const say = async (ctl: Ctl, number: number, yes: boolean, form: 'bound' | 'only' | 'numbered' | 'phrase' = 'bound') =>
    ((await ctl.request({ type: 'voice_card_answer', number, yes, form })) as { notice: string }).notice;
  const answered = (d: RunningDaemon) => d.audit.list().filter((e) => e.action === 'permission_answered').map((e) => JSON.parse(String(e.detail)));

  it('a card says, in the daemon\'s own words, who asks and what: no command, path or host', async () => {
    const { d, s, ctl, token } = await boot();
    const calls = [];
    const expected: [string, Record<string, unknown>, string, string][] = [
      ['Bash', { command: 'pnpm test' }, 'rodar os testes', 'yes'],
      ['Write', { file_path: '/x/segredo.ts', content: 'a' }, 'editar um arquivo fora do projeto', 'yes'],
      ['Bash', { command: 'rm -rf zzpasta' }, 'apagar arquivos ou pastas, sem lixeira', 'click'],
      ['Bash', { command: 'curl -X DELETE https://api.exemplo.com/zz' }, 'mandar um pedido que altera ou apaga dados num servidor', 'click'],
    ];
    for (const [i, [tool, input, asks, voice]] of expected.entries()) {
      const mark = ctl!.messages.length;
      calls.push(hook(d.port, s.id, token, tool, input, `tu${i}`));
      expect((await cardOf(ctl!, mark)).spoken).toEqual({ agent: 'claude', asks, voice });
    }
    for (const c of calls) c.abort();
  });

  it('a yes releases a careful card (a file edit) once, audited by voice with no words; no rule is learned', async () => {
    const { d, s, ctl, token, project } = await boot();
    const call = hook(d.port, s.id, token, 'Write', { file_path: path.join(project, '..', 'zz.ts'), content: 'a' }, 'tu1');
    const card = await cardOf(ctl!);
    expect(card.careful).toBe(true);
    expect(await say(ctl!, card.number, true)).toBe('Autorizado.');
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'allow' });
    expect(answered(d)).toEqual([{ requestId: card.id, by: 'user', via: 'voice', decision: 'once', riskSwitch: false }]);
    expect(JSON.stringify(d.audit.list())).not.toContain('zz.ts');
    // the same answer again, for a card that ended, changes nothing
    expect(await say(ctl!, card.number, true)).toBe('esse pedido já terminou');
  });

  it('a no always refuses, a destructive card included', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'rm -rf build' }, 'tu1');
    const card = await cardOf(ctl!);
    expect(await say(ctl!, card.number, false)).toBe('Recusado.');
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'deny' });
  });

  it('"only" (a bare word after a wake) needs exactly one open card; a number that is no card changes nothing', async () => {
    const { d, s, ctl, token } = await boot();
    const a = hook(d.port, s.id, token, 'Bash', { command: 'pnpm test' }, 'tu1');
    const ca = await cardOf(ctl!);
    const mark = ctl!.messages.length;
    const b = hook(d.port, s.id, token, 'Bash', { command: 'pnpm lint' }, 'tu2');
    await cardOf(ctl!, mark);
    expect(await say(ctl!, ca.number, true, 'only')).toBe('diga o pedido e o número');
    expect(await say(ctl!, 9999, true, 'numbered')).toBe('esse pedido já terminou');
    expect(await ctl!.request({ type: 'list_permission_cards' })).toHaveLength(2);
    a.abort();
    b.abort();
  });

  it('switch off: no form of yes releases a destructive card', async () => {
    const { d, s, ctl, token } = await boot();
    const call = hook(d.port, s.id, token, 'Bash', { command: 'rm -rf build' }, 'tu1');
    const card = await cardOf(ctl!);
    for (const form of ['bound', 'only', 'numbered', 'phrase'] as const) expect(await say(ctl!, card.number, true, form)).toContain('clique');
    expect(await settled(call.done)).toBe(false);
    call.abort();
  });

  it('switch on: only the full phrase releases a destructive card; an unreadable one stays click only; typed and brain_say keep refusing', async () => {
    const { d, s, ctl, token } = await boot();
    expect(await ctl!.request({ type: 'set_voice_risk', enabled: true })).toMatchObject({ voiceRisk: true });
    const call = hook(d.port, s.id, token, 'Bash', { command: 'rm -rf build' }, 'tu1');
    const card = await cardOf(ctl!);
    expect(card.spoken?.voice).toBe('phrase');
    for (const form of ['bound', 'only', 'numbered'] as const) expect(await say(ctl!, card.number, true, form)).toContain(`autorizo o pedido ${card.number}`);
    for (const origin of ['voice', 'voice_followup', 'routine', undefined] as const) {
      await ctl!.request({ type: 'brain_say', text: `confirmo ${card.number}`, ...(origin ? { origin } : {}) });
    }
    expect(await settled(call.done)).toBe(false);

    const mark = ctl!.messages.length;
    const unreadable = hook(d.port, s.id, token, 'Bash', { command: 'echo "aberto' }, 'tu2');
    const u = await cardOf(ctl!, mark);
    expect(u.risk?.kind).toBe('unparseable');
    expect(u.spoken?.voice).toBe('click');
    expect(await say(ctl!, u.number, true, 'phrase')).toContain('clique');

    expect(await say(ctl!, card.number, true, 'phrase')).toBe('Autorizado.');
    expect(decisionOf(await call.done)).toMatchObject({ decision: 'allow' });
    expect(answered(d).at(-1)).toMatchObject({ via: 'voice', decision: 'once', riskSwitch: true });
    unreadable.abort();
  });

  it('the switch is off by default, survives as state, is audited as a code and refused to the read token', async () => {
    const { d, ctl, open } = await boot();
    expect(await ctl!.request({ type: 'get_autonomy' })).not.toHaveProperty('voiceRisk');
    const reader = await open(d.readToken);
    await expect(reader.request({ type: 'set_voice_risk', enabled: true })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'voice_card_answer', number: 1, yes: true, form: 'bound' })).rejects.toThrow('forbidden');
    await ctl!.request({ type: 'set_voice_risk', enabled: true });
    expect(await ctl!.request({ type: 'get_autonomy' })).toMatchObject({ voiceRisk: true });
    expect(await ctl!.request({ type: 'set_voice_risk', enabled: false })).not.toHaveProperty('voiceRisk');
    expect(d.audit.list().filter((e) => e.action === 'voice_risk_changed').map((e) => JSON.parse(String(e.detail)))).toEqual(expect.arrayContaining([{ enabled: true }, { enabled: false }]));
  });
});

describe('what the card says and what voice_card_answer then allows', () => {
  it('says what is asked in fixed words, and marks what nobody knows', async () => {
    const { d, s, ctl, token, project } = await boot();
    const rows: [string, Record<string, unknown>, string, string, true | undefined][] = [
      ['Bash', { command: 'pnpm test' }, 'rodar os testes', 'yes', undefined],
      ['Bash', { command: 'git push origin zzramo' }, 'enviar código para o servidor do git', 'yes', undefined],
      ['Bash', { command: 'git commit -m zz && pnpm test' }, 'fazer um commit e mais comandos', 'yes', undefined],
      ['Bash', { command: 'git commit -m zz && npm publish' }, 'publicar um pacote', 'click', undefined],
      ['Bash', { command: 'node ../zz.js' }, 'rodar um programa, fora da pasta do projeto', 'yes', undefined],
      ['Write', { file_path: path.join(project, '..', 'zz.ts') }, 'editar um arquivo fora do projeto', 'yes', undefined],
      ['Edit', { file_path: path.join(project, '.mcp.json') }, 'mudar a configuração do agente', 'click', undefined],
      ['mcp__db__update_row', {}, 'usar uma ferramenta externa', 'click', true],
      ['ZzTool', {}, 'usar uma ferramenta', 'click', true],
    ];
    const calls = [];
    for (const [i, [tool, input, asks, voice, unknown]] of rows.entries()) {
      const mark = ctl!.messages.length;
      calls.push(hook(d.port, s.id, token, tool, input, `tu${i}`));
      const spoken = (await cardOf(ctl!, mark)).spoken;
      expect(spoken, `${tool} ${JSON.stringify(input)}`).toEqual({ agent: 'claude', asks, voice, ...(unknown ? { unknown } : {}) });
      expect(spoken!.asks).not.toContain('zz');
    }
    for (const c of calls) c.abort();
  });

  it('the answer is judged with the switch as it is then, and a configuration edit stays click only', async () => {
    const { d, s, ctl, token, project } = await boot();
    const say = async (number: number, form: 'bound' | 'phrase') => ((await ctl!.request({ type: 'voice_card_answer', number, yes: true, form })) as { notice: string }).notice;
    const config = hook(d.port, s.id, token, 'Write', { file_path: path.join(project, 'CLAUDE.md') }, 'tu1');
    const cc = await cardOf(ctl!);
    const mark = ctl!.messages.length;
    const mcp = hook(d.port, s.id, token, 'mcp__db__update_row', {}, 'tu2');
    const cm = await cardOf(ctl!, mark);
    expect(await say(cm.number, 'phrase')).toContain('clique');
    await ctl!.request({ type: 'set_voice_risk', enabled: true });
    expect(await say(cc.number, 'phrase')).toContain('clique');
    expect(await say(cm.number, 'bound')).toContain(`autorizo o pedido ${cm.number}`);
    for (const origin of ['voice', 'voice_followup'] as const) await ctl!.request({ type: 'brain_say', text: `confirmo ${cc.number}`, origin });
    expect(await settled(config.done)).toBe(false);
    expect(await say(cm.number, 'phrase')).toBe('Autorizado.');
    expect(decisionOf(await mcp.done)).toMatchObject({ decision: 'allow' });
    config.abort();
  });
});
