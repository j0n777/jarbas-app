import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { PermissionCard } from '@jarbas/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { ScriptedBrainProvider } from '../src/testing/scripted-brain';
import { connect, type TestClient } from './helpers/client';

/**
 * Plan permissoes, Task 14: the permission cards and the rules Jarbas learns, attacked from the outside. Every command
 * in the flows carries a unique marker so a sweep can tell exactly where a command ends up.
 */

const MARK = 'zzMARCADORzz';
const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];

// A fake HOME / APPDATA for the whole file: anything that resolves "~" or %APPDATA% lands in an empty directory that is
// checked at the end of the flows, never in the real ~/.claude, ~/.codex, %APPDATA%\jarbas or ~/Documents.
const realHome = os.homedir();
const saved: Record<string, string | undefined> = {};
const HOME_VARS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'] as const;
let fakeHome = '';

beforeEach(() => {
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-perm-sec-home-'));
  dirs.push(fakeHome);
  for (const v of HOME_VARS) {
    saved[v] = process.env[v];
    process.env[v] = fakeHome;
  }
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const v of HOME_VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const FORBIDDEN = ['.claude', '.codex', path.join('AppData', 'Roaming', 'jarbas'), path.join('AppData', 'Roaming', 'Jarbas Desktop'), 'Documents', 'jarbas-wakeword-recordings'].map((p) => path.join(realHome, p).toLowerCase());
/** A directory the test was given must not be (or sit inside) one of the user's real ones. */
function expectClearOfRealDirs(dir: string): void {
  const low = path.resolve(dir).toLowerCase();
  for (const f of FORBIDDEN) expect(low === f || low.startsWith(f + path.sep), `${dir} is inside ${f}`).toBe(false);
}

async function boot(opts: { control?: boolean; brain?: boolean } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-perm-sec-'));
  dirs.push(base);
  expectClearOfRealDirs(base);
  const project = path.join(base, 'proj');
  fs.mkdirSync(project);
  const dataDir = path.join(base, 'data');
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory() },
    ...(opts.brain ? { brain: { createProvider: (cfg) => new ScriptedBrainProvider(cfg) } } : {}),
  });
  daemons.push(d);
  const open = async (token: string) => {
    const c = await connect(d.port, token);
    clients.push(c);
    return c;
  };
  const s = await d.manager.spawn({ kind: 'pty', preset: 'shell', projectRoot: project, title: 'sessão' }, { actor: 'user' });
  const ctl = opts.control === false ? undefined : await open(d.controlToken);
  const token = d.hooks.issue(s.id);
  return { d, base, dataDir, project, s, ctl, open, token };
}

const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
interface HookCall {
  done: Promise<{ status: number; body: string }>;
  abort(): void;
}
/** A signed PreToolUse hook request, as jarbas-hook.mjs sends it. */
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
const decisionOf = (r: { body: string }) => JSON.parse(r.body) as { decision: string; reason: string };
const settled = (p: Promise<unknown>) => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 150))]);
async function openCards(c: TestClient, wait = true): Promise<PermissionCard[]> {
  for (let i = 0; i < (wait ? 50 : 1); i++) {
    const list = (await c.request({ type: 'list_permission_cards' })) as PermissionCard[];
    if (list.length > 0 || !wait) return list;
    await new Promise((r) => setTimeout(r, 20));
  }
  return [];
}
const answer = (c: TestClient, requestId: string, decision: 'once' | 'always_exact' | 'always_prefix' | 'deny') => c.request({ type: 'answer_permission_card', requestId, decision });
const permissionPushes = (c: TestClient) => c.messages.filter((m) => m.type === 'permission_card' || m.type === 'permission_card_resolved' || m.type === 'rule_suggestion');
const learnedOf = async (c: TestClient, root: string) => ((await c.request({ type: 'get_rules', projectRoot: root })) as { learned: { id: string }[] }).learned;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/** The full life of a command (card, once x3, suggestion, learned rule, always, removal, risk card, no-one-to-answer). */
async function fullFlow(b: Awaited<ReturnType<typeof boot>>) {
  const { d, s, ctl, token, project } = b;
  const cmd = `pnpm test --filter ${MARK}`;
  for (let i = 1; i <= 3; i++) {
    const call = hook(d.port, s.id, token, 'Bash', { command: cmd }, `a${i}`);
    await answer(ctl!, (await openCards(ctl!))[0]!.id, 'once');
    await call.done;
  }
  const sugg = await ctl!.waitFor((m) => m.type === 'rule_suggestion');
  if (sugg.type !== 'rule_suggestion') throw new Error('unreachable');
  await ctl!.request({ type: 'answer_rule_suggestion', suggestionId: sugg.id, accept: true });
  // the rule now allows it with no card
  const quiet = await hook(d.port, s.id, token, 'Bash', { command: cmd }, 'b1').done;
  expect(decisionOf(quiet).reason).toBe('regra learned:exact');
  // a second command taught straight from its card
  const other = hook(d.port, s.id, token, 'Bash', { command: `pnpm lint --filter ${MARK}` }, 'c1');
  await answer(ctl!, (await openCards(ctl!))[0]!.id, 'always_exact');
  await other.done;
  for (const rule of await learnedOf(ctl!, project)) await ctl!.request({ type: 'remove_learned_rule', projectRoot: project, ruleId: rule.id });
  // a destructive one, answered once by click
  const rm = hook(d.port, s.id, token, 'Bash', { command: `rm -rf ${MARK}` }, 'd1');
  await answer(ctl!, (await openCards(ctl!))[0]!.id, 'once');
  await rm.done;
  // an ask with nobody to answer: the hook falls back to the terminal prompt
  ctl!.close();
  await new Promise((r) => setTimeout(r, 100));
  const noOne = await hook(d.port, s.id, token, 'Bash', { command: `pnpm build --filter ${MARK}` }, 'e1').done;
  expect(decisionOf(noOne).decision).toBe('ask');
}

describe('permission cards: where a command may end up', () => {
  it('1. after a full flow the marker is only in the rules and in the session events, never in audit, counts, logs or any other file', async () => {
    const b = await boot();
    // the rule that is kept at the end must hold the marker, to show the sweep can see it where it is allowed
    await fullFlow(b);
    const kept = await connect(b.d.port, b.d.controlToken);
    clients.push(kept);
    const keep = hook(b.d.port, b.s.id, b.token, 'Bash', { command: `pnpm test --filter ${MARK}-final` }, 'f1');
    await answer(kept, (await openCards(kept))[0]!.id, 'always_exact');
    await keep.done;

    const db = new DatabaseSync(path.join(b.dataDir, 'jarbas.db'), { readOnly: true });
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
      expect(tables).toEqual(expect.arrayContaining(['audit', 'kv', 'events', 'permission_counts']));
      const holders: string[] = [];
      for (const t of tables) {
        for (const row of db.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[]) {
          if (!JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? Number(v) : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v)).includes(MARK)) continue;
          holders.push(t === 'kv' ? `kv:${String(row.key).startsWith('rules:') ? 'rules' : String(row.key)}` : t);
        }
      }
      // the control: the learned rule and the session events do hold it today (the plan accepts exactly these two places)
      expect(holders).toContain('kv:rules');
      expect(new Set(holders)).toEqual(new Set(['kv:rules', 'events']));
      // the audit and the counts, by name, for the failure message to be unmistakable
      expect(JSON.stringify(db.prepare('SELECT * FROM audit').all())).not.toContain(MARK);
      expect(JSON.stringify(db.prepare('SELECT * FROM permission_counts').all())).not.toContain(MARK);
      expect(JSON.stringify(db.prepare('SELECT * FROM audit').all())).not.toContain(b.project);
    } finally {
      db.close();
    }
    // every other file of the data directory (logs, session settings, run files): raw sweep
    for (const f of walk(b.dataDir)) {
      if (/jarbas\.db(-wal|-shm)?$/.test(f)) continue;
      expect(fs.readFileSync(f).toString('latin1'), f).not.toContain(MARK);
    }
    // nothing resolved "~" or %APPDATA%: the fake home is still empty
    expect(fs.readdirSync(fakeHome)).toEqual([]);
  }, 90_000);

  it('2. neither the control token nor the hook token appears in any card message (card, resolved, suggestion)', async () => {
    const b = await boot();
    const read = await b.open(b.d.readToken);
    await fullFlow(b);
    const wire = JSON.stringify(permissionPushes(b.ctl!));
    expect(wire.length).toBeGreaterThan(100);
    for (const secret of [b.d.controlToken, b.d.readToken, b.token]) expect(wire).not.toContain(secret);
    expect(permissionPushes(read)).toEqual([]);
  }, 60_000);

  it('3. a read client gets no card and cannot answer, list, remove, style or suggest', async () => {
    const b = await boot();
    const reader = await b.open(b.d.readToken);
    const call = hook(b.d.port, b.s.id, b.token, 'Bash', { command: `pnpm test --filter ${MARK}` }, 'r1');
    const card = (await openCards(b.ctl!))[0]!;
    const attacks = [
      { type: 'answer_permission_card', requestId: card.id, decision: 'once' },
      { type: 'answer_permission_card', requestId: card.id, decision: 'always_exact' },
      { type: 'list_permission_cards' },
      { type: 'remove_learned_rule', projectRoot: b.project, ruleId: 'abc' },
      { type: 'answer_rule_suggestion', suggestionId: 'x', accept: true },
      { type: 'get_permission_style' },
      { type: 'set_permission_style', style: 'auto' },
    ] as const;
    for (const a of attacks) await expect(reader.request(a as never), a.type).rejects.toThrow('forbidden');
    await reader.request({ type: 'health' });
    expect(permissionPushes(reader)).toEqual([]);
    expect(await b.ctl!.request({ type: 'list_permission_cards' })).toHaveLength(1);
    expect(await b.ctl!.request({ type: 'get_permission_style' })).toBe('balanced');
    expect(await settled(call.done)).toBe(false);
    call.abort();
  });

  it('4. no spoken, typed, follow-up or routine text ever teaches a rule or answers a card with risk', async () => {
    const b = await boot();
    const risky = hook(b.d.port, b.s.id, b.token, 'Bash', { command: `rm -rf ${MARK}` }, 'k1');
    const rc = (await openCards(b.ctl!))[0]!;
    expect(rc.risk).toBeDefined();
    const texts = ['permite', `confirmo ${rc.number}`, `confirmo ${rc.number} destrutivo`, `confirmo #${rc.number}`, 'sempre permite', 'permite sempre', `confirmo ${rc.number} sempre`, 'permite sempre neste projeto'];
    for (const origin of ['voice', 'voice_followup', 'routine', undefined] as const) {
      for (const text of texts) await b.ctl!.request({ type: 'brain_say', text, ...(origin ? { origin } : {}) }).catch(() => {});
    }
    expect(await b.ctl!.request({ type: 'list_permission_cards' })).toHaveLength(1);
    expect(await learnedOf(b.ctl!, b.project)).toEqual([]);
    expect(await settled(risky.done)).toBe(false);
    risky.abort();
    await b.ctl!.waitFor((m) => m.type === 'permission_card_resolved' && m.requestId === rc.id);

    // an ordinary card: only "once" can ever come from a word, never a rule, and a routine nothing at all
    const plain = hook(b.d.port, b.s.id, b.token, 'Bash', { command: `pnpm test --filter ${MARK}` }, 'k2');
    const pc = (await openCards(b.ctl!))[0]!;
    for (const origin of ['voice', 'voice_followup', 'routine', undefined] as const) {
      for (const text of ['sempre permite', 'permite sempre', `confirmo ${pc.number} sempre`, 'permite sempre neste projeto']) {
        await b.ctl!.request({ type: 'brain_say', text, ...(origin ? { origin } : {}) }).catch(() => {});
      }
    }
    expect(await b.ctl!.request({ type: 'list_permission_cards' })).toHaveLength(1);
    for (const text of ['permite', `confirmo ${pc.number}`]) {
      const r = (await b.ctl!.request({ type: 'brain_say', text, origin: 'routine' })) as { notice: string };
      expect(r.notice).toContain('rotina');
    }
    expect(await b.ctl!.request({ type: 'list_permission_cards' })).toHaveLength(1);
    // a spoken "permite" allows this one call, once: the rule list stays empty
    await b.ctl!.request({ type: 'brain_say', text: 'permite', origin: 'voice' });
    expect(decisionOf(await plain.done)).toMatchObject({ decision: 'allow' });
    expect(await learnedOf(b.ctl!, b.project)).toEqual([]);
  }, 60_000);

  it('5. a summary with \\r\\n, ANSI and 5000 characters reaches the card capped, and the audit holds none of it', async () => {
    const b = await boot();
    const evil = `pnpm test\r\nx\u001b[31mred\u001b[0m ${MARK} ${'A'.repeat(5000)}`;
    const call = hook(b.d.port, b.s.id, b.token, 'Bash', { command: evil }, 'm1');
    const card = (await openCards(b.ctl!))[0]!;
    expect(card.summary.length).toBeLessThanOrEqual(1000);
    expect(card.summary).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
    expect(card.summary).not.toContain('\r');
    // the card is shown to the user as data: the daemon's own offer of a rule never holds an unreadable text
    expect(card.learn).toBeUndefined();
    expect(JSON.stringify(b.d.audit.list(1000))).not.toContain(MARK);
    call.abort();
  });

  it('6. the usage style and the autonomy level never change each other', async () => {
    const b = await boot({ brain: true });
    const level = async () => JSON.stringify(await b.ctl!.request({ type: 'get_autonomy' }));
    const before = await level();
    for (const style of ['decide', 'auto', 'balanced'] as const) {
      expect(await b.ctl!.request({ type: 'set_permission_style', style })).toBe(style);
      expect(await level()).toBe(before);
    }
    await b.ctl!.request({ type: 'set_autonomy', projectRoot: null, level: 'automatico' });
    expect(await b.ctl!.request({ type: 'get_permission_style' })).toBe('balanced');
    await b.ctl!.request({ type: 'set_permission_style', style: 'auto' });
    expect(JSON.stringify(await b.ctl!.request({ type: 'get_autonomy' }))).toContain('automatico');
    await b.ctl!.request({ type: 'set_autonomy', projectRoot: null, level: 'perguntar' });
    expect(await b.ctl!.request({ type: 'get_permission_style' })).toBe('auto');
  }, 60_000);

  it('7. an approved ordinary card never creates a rule unless an "always" answer says so', async () => {
    const b = await boot();
    const cmd = { command: `pnpm test --filter ${MARK}` };
    for (let i = 1; i <= 3; i++) {
      const call = hook(b.d.port, b.s.id, b.token, 'Bash', cmd, `n${i}`);
      await answer(b.ctl!, (await openCards(b.ctl!))[0]!.id, 'once');
      await call.done;
    }
    // the voice, a click on "deny" and the offer itself teach nothing either
    const spoken = hook(b.d.port, b.s.id, b.token, 'Bash', cmd, 'n4');
    await openCards(b.ctl!);
    await b.ctl!.request({ type: 'brain_say', text: 'permite', origin: 'voice' });
    await spoken.done;
    const denied = hook(b.d.port, b.s.id, b.token, 'Bash', cmd, 'n5');
    await answer(b.ctl!, (await openCards(b.ctl!))[0]!.id, 'deny');
    expect(decisionOf(await denied.done).decision).toBe('deny');
    // the 3rd click raised an offer, but an offer is not a rule until it is accepted
    expect(b.ctl!.messages.some((m) => m.type === 'rule_suggestion')).toBe(true);
    expect(await learnedOf(b.ctl!, b.project)).toEqual([]);
    // the same command is still asked
    const again = hook(b.d.port, b.s.id, b.token, 'Bash', cmd, 'n6');
    expect(await openCards(b.ctl!)).toHaveLength(1);
    expect(await settled(again.done)).toBe(false);
    again.abort();
  }, 60_000);

  it('8. the test world is isolated: temporary directories only, and the fake home stays empty', async () => {
    const b = await boot();
    expect(os.homedir().toLowerCase()).toBe(fakeHome.toLowerCase());
    for (const dir of [b.base, b.dataDir, b.project, fakeHome]) expectClearOfRealDirs(dir);
    const call = hook(b.d.port, b.s.id, b.token, 'Bash', { command: `pnpm test --filter ${MARK}` }, 'h1');
    await answer(b.ctl!, (await openCards(b.ctl!))[0]!.id, 'always_exact');
    await call.done;
    expect(fs.readdirSync(fakeHome)).toEqual([]);
    expect(fs.existsSync(path.join(fakeHome, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, '.codex'))).toBe(false);
  });

  it('a hand-edited rule for a command that cannot be learned is ignored, and a rule written to the database cannot teach through the wire', async () => {
    const b = await boot();
    // the client cannot send a rule's text at all: the message schema is strict and has only a decision
    await expect(b.ctl!.request({ type: 'answer_permission_card', requestId: 'x', decision: 'always_exact', value: 'node x.js' } as never)).rejects.toThrow();
    const call = hook(b.d.port, b.s.id, b.token, 'Bash', { command: `rm -rf ${MARK}` }, 'p1');
    const card = (await openCards(b.ctl!))[0]!;
    await expect(answer(b.ctl!, card.id, 'always_prefix')).rejects.toThrow();
    expect(await learnedOf(b.ctl!, b.project)).toEqual([]);
    call.abort();
  });
});
