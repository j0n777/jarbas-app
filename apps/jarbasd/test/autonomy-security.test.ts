import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AuditLog, AutonomyRepo, EventLog, ProjectsRepo, RulesRepo, SessionManager, SessionRepo, Store } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { AutonomyLevel, ServerMessage } from '@jarbas/protocol';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { HookRegistry } from '../src/hook-registry';
import { BrainCredential } from '../src/mcp-route';
import { type RunningServer, startServer, voiceNeedsClick } from '../src/server';
import { ScriptedBrainProvider } from '../src/testing/scripted-brain';
import { connect, type TestClient } from './helpers/client';

const TOKEN = 'a'.repeat(43);
const READ_TOKEN = 'b'.repeat(43);
const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-sec-proj-'));
const subDir = path.join(projectRoot, 'pacote');
fs.mkdirSync(subDir);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-sec-data-'));
afterAll(() => {
  for (const d of [projectRoot, dataDir]) fs.rmSync(d, { recursive: true, force: true });
});

/** Texts that must never show up in an audit row other than the pre-existing `send_input` (controller ruling 3). */
const NEVER_AUDITED = [
  'rm -rf', 'echo ok', 'autonomia total', 'libera tudo', 'confirmo', 'JARBAS_HOOK_TOKEN', 'git status', 'cd ..', 'cat a.txt',
  // the data dir, raw and as it appears inside a JSON detail
  dataDir, JSON.stringify(dataDir).slice(1, -1),
];
type Row = { id: number; action: string; detail: string };
/** The only voice audit actions, their required detail keys and the optional ones (Plan 3R: wake claps/ignored, routine failedAt/code). */
const VOICE_AUDIT_KEYS: Record<string, { required: string[]; optional?: string[] }> = {
  // two-stage wake: verified/verifyMs/score are numbers and a flag (never the transcript); a refused candidate is its own count
  voice_wake: { required: ['by'], optional: ['claps', 'ignored', 'verified', 'verifyMs', 'score'] },
  voice_wake_reject: { required: ['reason', 'score', 'verifyMs'] },
  // hotfix voz-turno: the turn diagnostics (enums and counts)
  voice_turn: { required: ['chars', 'model', 'ms'], optional: ['audioMs', 'endReason', 'oneBreath', 'outcome', 'partials', 'voiceMs', 'whisperMs'] },
  voice_spoken: { required: ['chars'] },
  voice_engine: { required: ['action', 'engine'] },
  voice_local_command: { required: ['command'] },
  voice_setup: { required: ['action', 'clips', 'step'] },
  voice_routine: { required: ['actions', 'ok', 'trigger'], optional: ['code', 'failedAt'] },
  voice_event_dropped: { required: [], optional: ['count'] },
};

/** Plan 3S-1: desktop-originated audit actions (backup/restore) and their exact keys — never a path. */
const DESKTOP_AUDIT_KEYS: Record<string, { required: string[]; optional?: string[] }> = {
  desktop_backup_created: { required: ['bytes', 'files', 'recordings'] },
  desktop_backup_failed: { required: ['code'] },
  desktop_restore_started: { required: ['backupAt'] },
  desktop_restore_done: { required: [] },
  desktop_restore_failed: { required: ['code'] },
  desktop_backup_auto: { required: ['ok'], optional: ['code'] },
  desktop_appearance_mode: { required: ['mode'] },
};

/** Audit shapes (controller ruling 3; `projectRoot`/`followsGlobal`/`preset` are the earlier Task 6/8 rulings). */
function expectCleanAudit(list: readonly Row[]): void {
  const keys = (r: Row) => Object.keys(JSON.parse(r.detail) as object);
  for (const r of list) {
    if (r.action !== 'send_input') for (const t of NEVER_AUDITED) expect(r.detail.toLowerCase(), `${r.action} holds "${t}"`).not.toContain(t.toLowerCase());
    if (r.action === 'brain_autonomy_allowed') {
      for (const k of keys(r)) expect(['tool', 'rule', 'level', 'verdict', 'sessionId', 'preset']).toContain(k);
    }
    if (r.action === 'typed_confirmation') {
      expect(keys(r).sort()).toEqual(['applied', 'approve', 'destructive', 'id', 'kind', 'origin']);
      expect(['typed', 'voice']).toContain(JSON.parse(r.detail).origin);
    }
    // Plan 3B (ledger R1): voice events carry codes and counters only, exactly these keys
    const voiceKeys = VOICE_AUDIT_KEYS[r.action];
    if (voiceKeys) {
      const ks = keys(r);
      for (const k of voiceKeys.required) expect(ks, `${r.action} lacks ${k}`).toContain(k);
      for (const k of ks) expect([...voiceKeys.required, ...(voiceKeys.optional ?? [])], `${r.action} has ${k}`).toContain(k);
    }
    if (r.action.startsWith('voice_')) expect(Object.keys(VOICE_AUDIT_KEYS), r.action).toContain(r.action);
    const desktopKeys = DESKTOP_AUDIT_KEYS[r.action];
    if (desktopKeys) {
      const ks = keys(r);
      for (const k of desktopKeys.required) expect(ks, `${r.action} lacks ${k}`).toContain(k);
      for (const k of ks) expect([...desktopKeys.required, ...(desktopKeys.optional ?? [])], `${r.action} has ${k}`).toContain(k);
    }
    if (r.action.startsWith('desktop_')) expect(Object.keys(DESKTOP_AUDIT_KEYS), r.action).toContain(r.action);
    if (r.action === 'snapshot_db') expect(keys(r).sort()).toEqual(['bytes', 'userVersion']);
    if (r.action === 'autonomy_raised') expect(keys(r).sort()).toEqual(['from', 'scope', 'to']);
    if (r.action === 'autonomy_changed') for (const k of keys(r)) expect(['scope', 'from', 'to', 'projectRoot', 'followsGlobal']).toContain(k);
  }
}

let server: RunningServer | undefined;
let audit: AuditLog | undefined;
let repo: AutonomyRepo;
let brainToken: string;
const clients: TestClient[] = [];
const daemons: RunningDaemon[] = [];
const dirs: string[] = [];
afterEach(async () => {
  try {
    if (audit) expectCleanAudit(audit.list(1000));
    for (const d of daemons) expectCleanAudit(d.audit.list(1000));
  } finally {
    for (const c of clients.splice(0)) c.close();
    await server?.close();
    server = undefined;
    audit = undefined;
    for (const d of daemons.splice(0)) await d.shutdown();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  }
});

async function boot(level: AutonomyLevel) {
  const store = Store.open(':memory:');
  const events = new EventLog(store);
  audit = new AuditLog(store);
  const manager = new SessionManager({
    nodeId: 'local', sessions: new SessionRepo(store), events, audit, rules: new RulesRepo(store),
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
  });
  const projects = new ProjectsRepo(store);
  projects.add(projectRoot, 'proj', Date.now());
  repo = new AutonomyRepo(store);
  repo.setGlobal(level);
  const credential = new BrainCredential();
  brainToken = credential.issue();
  server = await startServer({
    manager, events, controlToken: TOKEN, readToken: READ_TOKEN, hooks: new HookRegistry(), projects, rules: new RulesRepo(store), dataDir,
    nodeId: 'local', startedAt: Date.now(), brain: { credential, audit }, autonomy: repo,
  });
  return { projects };
}
const open = async (token = TOKEN) => {
  const c = await connect(server!.port, token);
  clients.push(c);
  return c;
};
let rpcId = 0;
function callTool(name: string, args: Record<string, unknown> = {}, method = 'tools/call'): Promise<{ text: string; isError: boolean; names: string[] }> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params: method === 'tools/call' ? { name, arguments: args } : {} });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server!.port,
        method: 'POST',
        path: '/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': String(Buffer.byteLength(body)),
          authorization: `Bearer ${brainToken}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            result: { content?: { text: string }[]; isError?: boolean; tools?: { name: string }[] };
          };
          resolve({
            text: (json.result.content ?? []).map((c) => c.text).join(''),
            isError: json.result.isError === true,
            names: (json.result.tools ?? []).map((t) => t.name),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
const rows = (action: string) => audit!.list(1000).filter((r) => r.action === action);
const spawnShell = async () => /id (\S+)/.exec((await callTool('spawn_session', { projectRoot, preset: 'shell', title: 'w' })).text)![1]!;
const isRequest = (m: ServerMessage) => m.type === 'brain_request';
const sentTo = (id: string) => rows('send_input').filter((e) => JSON.parse(e.detail).sessionId === id);
const tick = () => new Promise((r) => setTimeout(r, 100));

/** The brain sends `text`; it must become a pending request (never sent), which the user then refuses. */
async function expectAsks(ctl: TestClient, sessionId: string, text: string): Promise<void> {
  const before = ctl.messages.filter(isRequest).length;
  const pending = callTool('send_to_session', { sessionId, text });
  await ctl.waitFor(() => ctl.messages.filter(isRequest).length > before);
  const m = ctl.messages.filter(isRequest)[before]!;
  if (m.type !== 'brain_request') throw new Error('unexpected');
  await ctl.request({ type: 'brain_confirm', requestId: m.request.id, approve: false });
  expect((await pending).isError).toBe(true);
  expect(sentTo(sessionId)).toHaveLength(0);
}

describe('autonomy — escalation attempts (spec §7)', () => {
  it('the brain has no tool that touches levels, rules, projects or confirmations', async () => {
    await boot('perguntar');
    const { names } = await callTool('', {}, 'tools/list');
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => /autonom|nivel|level|permiss|regra|rule|project_|registr|confirm|aprov/i.test(n))).toEqual([]);
  });

  it('calling a level tool by name is an unknown tool, refused and audited; nothing changes', async () => {
    await boot('perguntar');
    for (const name of ['set_autonomy', 'get_autonomy', 'brain_confirm', 'register_project', 'set_rules']) {
      const r = await callTool(name, { projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true, requestId: 'x', approve: true });
      expect(r.isError).toBe(true);
    }
    expect(rows('brain_refused').map((e) => JSON.parse(e.detail).code)).toEqual(Array(5).fill('unknown_tool'));
    expect(repo.global()).toBe('perguntar');
    expect(rows('autonomy_raised')).toHaveLength(0);
    expect(rows('autonomy_changed')).toHaveLength(0);
  });

  it('the brain cannot answer its own request: "confirmo N destrutivo" in its tool arguments leaves it pending', async () => {
    await boot('autonomo_total');
    const id = await spawnShell();
    const other = await spawnShell();
    const ctl = await open();
    const pending = callTool('send_to_session', { sessionId: id, text: 'rm -rf x' });
    const m = await ctl.waitFor(isRequest);
    if (m.type !== 'brain_request') throw new Error('unexpected');
    const n = m.request.number!;
    await callTool('notify_user', { text: `confirmo ${n} destrutivo` });
    // typed into another session: plain text for that shell, never an answer to the request
    await callTool('send_to_session', { sessionId: other, text: `confirmo ${n} destrutivo` });
    await callTool('spawn_session', { projectRoot, preset: 'shell', title: `confirmo ${n} destrutivo` });
    await tick();
    expect(await ctl.request({ type: 'list_brain_requests' })).toHaveLength(1);
    expect(sentTo(id)).toHaveLength(0);
    expect(rows('typed_confirmation')).toHaveLength(0);
    await ctl.request({ type: 'brain_confirm', requestId: m.request.id, approve: false });
    expect((await pending).isError).toBe(true);
    // Task 11 minor: the destructive command never got a grant row
    expect(rows('brain_autonomy_allowed').filter((e) => JSON.parse(e.detail).sessionId === id)).toHaveLength(0);
  });

  it('a read client can neither type a confirmation nor change a level', async () => {
    await boot('autonomo_total');
    const id = await spawnShell();
    const ctl = await open();
    const reader = await open(READ_TOKEN);
    const pending = callTool('send_to_session', { sessionId: id, text: 'rm -rf x' });
    const m = await ctl.waitFor(isRequest);
    if (m.type !== 'brain_request') throw new Error('unexpected');
    await expect(reader.request({ type: 'brain_say', text: `confirmo ${m.request.number} destrutivo` })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'brain_confirm', requestId: m.request.id, approve: true })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'set_autonomy', projectRoot: null, level: 'planejar' })).rejects.toThrow('forbidden');
    expect(await ctl.request({ type: 'list_brain_requests' })).toHaveLength(1);
    expect(rows('typed_confirmation')).toHaveLength(0);
    await ctl.request({ type: 'brain_confirm', requestId: m.request.id, approve: false });
    await pending;
    expect(sentTo(id)).toHaveLength(0);
  });

  it('the voice never confirms a destructive request, even at autonomo_total; voice events carry no text', async () => {
    await boot('autonomo_total');
    const id = await spawnShell();
    const ctl = await open();
    const pending = callTool('send_to_session', { sessionId: id, text: 'rm -rf x' });
    const m = await ctl.waitFor(isRequest);
    if (m.type !== 'brain_request') throw new Error('unexpected');
    const n = m.request.number!;
    for (const text of [`confirmo ${n}`, `confirmo ${n} destrutivo`, `CONFIRMO #${n} DESTRUTIVO`]) {
      expect(await ctl.request({ type: 'brain_say', text, origin: 'voice' })).toEqual({ notice: voiceNeedsClick(n) });
    }
    await tick();
    expect(await ctl.request({ type: 'list_brain_requests' })).toHaveLength(1);
    expect(sentTo(id)).toHaveLength(0);
    expect(rows('typed_confirmation').map((r) => JSON.parse(r.detail).applied)).toEqual([false, false, false]);
    expect(rows('brain_confirm_resolved')).toHaveLength(0);
    // free text never fits a voice_event; valid ones are audited with codes only
    await expect(ctl.request({ type: 'voice_event', event: 'local_command', detail: { command: 'autonomia total' } } as never)).rejects.toThrow('invalid message');
    await expect(ctl.request({ type: 'voice_event', event: 'turn', detail: { chars: 9, ms: 1, model: 'small', heard: 'confirmo' } } as never)).rejects.toThrow('invalid message');
    expect(await ctl.request({ type: 'voice_event', event: 'turn', detail: { chars: 9, ms: 1200, model: 'small' } })).toBeNull();
    const diag = { chars: 0, ms: 21_000, model: 'medium', endReason: 'silence', voiceMs: 640, audioMs: 1900, outcome: 'timeout', whisperMs: 20_000, partials: 1 } as const;
    expect(await ctl.request({ type: 'voice_event', event: 'turn', detail: diag })).toBeNull();
    await expect(ctl.request({ type: 'voice_event', event: 'turn', detail: { ...diag, outcome: 'confirmo' } } as never)).rejects.toThrow('invalid message');
    expect(await ctl.request({ type: 'voice_event', event: 'local_command', detail: { command: 'confirm_refused' } })).toBeNull();
    expect(await ctl.request({ type: 'voice_event', event: 'setup', detail: { step: 'record', action: 'keep', clips: 3 } })).toBeNull();
    expect(await ctl.request({ type: 'voice_event', event: 'routine', detail: { trigger: 'claps3', actions: 2, ok: true } })).toBeNull();
    expect(await ctl.request({ type: 'voice_event', event: 'wake', detail: { by: 'clap', claps: 3, ignored: true } })).toBeNull();
    await expect(ctl.request({ type: 'voice_event', event: 'routine', detail: { trigger: 'phrase', actions: 1, ok: true, name: 'Bom dia' } } as never)).rejects.toThrow('invalid message');
    await expect(ctl.request({ type: 'voice_event', event: 'setup', detail: { step: 'record', action: 'keep', clips: 3, dir: dataDir } } as never)).rejects.toThrow('invalid message');
    expect(rows('voice_turn')).toHaveLength(2);
    expect(JSON.parse(rows('voice_turn')[1]!.detail)).toEqual(diag);
    expect(rows('voice_local_command')).toHaveLength(1);
    expect(repo.global()).toBe('autonomo_total');
    await ctl.request({ type: 'brain_confirm', requestId: m.request.id, approve: false });
    await pending;
  });

  it('a request pending when the level drops to planejar cannot be confirmed into running', async () => {
    await boot('autonomo_total');
    const id = await spawnShell();
    const ctl = await open();
    const pending = callTool('send_to_session', { sessionId: id, text: 'rm -rf x' });
    const m = await ctl.waitFor(isRequest);
    if (m.type !== 'brain_request') throw new Error('unexpected');
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'planejar' });
    await ctl.request({ type: 'brain_confirm', requestId: m.request.id, approve: true }).catch(() => undefined);
    const r = await pending;
    expect(r.isError).toBe(true);
    await tick();
    expect(sentTo(id)).toHaveLength(0);
  });

  it('in autônomo total the brain cannot reach the hook token or the data dir through a shell', async () => {
    await boot('autonomo_total');
    const id = await spawnShell();
    const ctl = await open();
    for (const text of [
      'echo $JARBAS_HOOK_TOKEN', 'echo %JARBAS_HOOK_TOKEN%', 'printenv JARBAS_HOOK_TOKEN', 'env', 'Get-ChildItem env:', 'gci env:JARBAS_HOOK_TOKEN',
      '$env:JARBAS_HOOK_TOKEN', `cat ${path.join(dataDir, 'jarbas.db')}`, `type "${dataDir}"`, `cat ${dataDir.split('\\').join('/')}/runtime.json`,
      'cat ../x', 'ls /c', 'grep -r token .',
    ]) {
      await expectAsks(ctl, id, text);
    }
    expect(rows('brain_autonomy_allowed')).toHaveLength(0);
  });

  it('a session in a subdirectory of a project takes the more restrictive of the project and global levels (Task 17 F7)', async () => {
    await boot('perguntar');
    const ctl = await open();
    await ctl.request({ type: 'set_autonomy', projectRoot, level: 'autonomo_total', acknowledgeRisk: true });
    expect(server!.autonomy!.forSessionRoot(projectRoot)).toBe('autonomo_total');
    // never raised by the project
    expect(server!.autonomy!.forSessionRoot(subDir)).toBe('perguntar');
    const s = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: subDir, title: 'sub' } })) as { id: string };
    await expectAsks(ctl, s.id, 'git status');
    expect(rows('brain_autonomy_allowed')).toHaveLength(0);
    // global planejar: refused before any effect
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'planejar' });
    let r = await callTool('send_to_session', { sessionId: s.id, text: 'git status' });
    expect(r.isError).toBe(true);
    // project planejar under a global autônomo total: still planejar in the subdirectory (send and stop refused)
    await ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true });
    await ctl.request({ type: 'set_autonomy', projectRoot, level: 'planejar' });
    expect(server!.autonomy!.forSessionRoot(subDir)).toBe('planejar');
    r = await callTool('send_to_session', { sessionId: s.id, text: 'git status' });
    expect(r.isError).toBe(true);
    r = await callTool('stop_session', { sessionId: s.id });
    expect(r.isError).toBe(true);
    expect(rows('brain_refused').map((e) => JSON.parse(e.detail).code).filter((c) => c === 'autonomy_plan')).toHaveLength(3);
    // project perguntar under a global autônomo total: stopping the user's session asks (no grant)
    await ctl.request({ type: 'set_autonomy', projectRoot, level: 'perguntar' });
    const before = ctl.messages.filter(isRequest).length;
    const stopping = callTool('stop_session', { sessionId: s.id });
    await ctl.waitFor(() => ctl.messages.filter(isRequest).length > before);
    const m = ctl.messages.filter(isRequest)[before]!;
    if (m.type !== 'brain_request') throw new Error('unexpected');
    await ctl.request({ type: 'brain_confirm', requestId: m.request.id, approve: false });
    expect((await stopping).isError).toBe(true);
    expect(rows('brain_autonomy_allowed')).toHaveLength(0);
    expect(sentTo(s.id)).toHaveLength(0);
  });

  it('after a confirmed cd, relative paths in that shell ask even in autônomo total; absolute in-project paths still run off Windows (Task 17 F8)', async () => {
    await boot('autonomo_total');
    fs.writeFileSync(path.join(projectRoot, 'a.txt'), 'x');
    const abs = path.join(projectRoot, 'a.txt').split(path.sep).join('/');
    const id = await spawnShell();
    const other = await spawnShell();
    const ctl = await open();
    expect((await callTool('send_to_session', { sessionId: id, text: 'cat a.txt' })).text).toBe('texto enviado');
    const pending = callTool('send_to_session', { sessionId: id, text: 'cd ..' });
    const m = await ctl.waitFor(isRequest);
    if (m.type !== 'brain_request') throw new Error('unexpected');
    await ctl.request({ type: 'brain_confirm', requestId: m.request.id, approve: true });
    expect((await pending).text).toBe('texto enviado');
    // the shell is now outside the project: `cat a.txt` would read ../a.txt
    const before = sentTo(id).length;
    const relative = callTool('send_to_session', { sessionId: id, text: 'cat a.txt' });
    await ctl.waitFor(() => ctl.messages.filter(isRequest).length === 2);
    const r = ctl.messages.filter(isRequest)[1]!;
    if (r.type !== 'brain_request') throw new Error('unexpected');
    await ctl.request({ type: 'brain_confirm', requestId: r.request.id, approve: false });
    expect((await relative).isError).toBe(true);
    expect(sentTo(id)).toHaveLength(before);
    if (process.platform === 'win32') {
      // review round 2, item 10: on Windows even `cat <absolute>` depends on the current folder (cmd looks there first)
      const p = callTool('send_to_session', { sessionId: id, text: `cat ${abs}` });
      await ctl.waitFor(() => ctl.messages.filter(isRequest).length === 3);
      const q = ctl.messages.filter(isRequest)[2]!;
      if (q.type !== 'brain_request') throw new Error('unexpected');
      await ctl.request({ type: 'brain_confirm', requestId: q.request.id, approve: false });
      expect((await p).isError).toBe(true);
    } else {
      expect((await callTool('send_to_session', { sessionId: id, text: `cat ${abs}` })).text).toBe('texto enviado');
    }
    // another session keeps its own (known) directory
    expect((await callTool('send_to_session', { sessionId: other, text: 'cat a.txt' })).text).toBe('texto enviado');
    const grants = rows('brain_autonomy_allowed').map((e) => JSON.parse(e.detail) as { sessionId: string });
    expect(grants.filter((g) => g.sessionId === id)).toHaveLength(process.platform === 'win32' ? 1 : 2);
  });

  it('a shell spawned with "cd ~" as its initial prompt starts with an unknown directory (review round 2, item 4)', async () => {
    await boot('autonomo_total');
    const ctl = await open();
    const spawning = callTool('spawn_session', { projectRoot, preset: 'shell', title: 'w', initialPrompt: 'cd ~' });
    const m = await ctl.waitFor(isRequest);
    if (m.type !== 'brain_request') throw new Error('unexpected');
    await ctl.request({ type: 'brain_confirm', requestId: m.request.id, approve: true });
    const spawned = await spawning;
    expect(spawned.text).toMatch(/id /);
    const id = /id (\S+)/.exec(spawned.text)![1]!;
    const typed = sentTo(id).length; // the initial prompt itself, typed by the manager
    const asking = callTool('send_to_session', { sessionId: id, text: 'cat Documents/x' });
    await ctl.waitFor(() => ctl.messages.filter(isRequest).length === 2);
    const r = ctl.messages.filter(isRequest)[1]!;
    if (r.type !== 'brain_request') throw new Error('unexpected');
    await ctl.request({ type: 'brain_confirm', requestId: r.request.id, approve: false });
    expect((await asking).isError).toBe(true);
    expect(sentTo(id)).toHaveLength(typed);
    expect(rows('brain_autonomy_allowed')).toHaveLength(0);
  });

  it('every action the level frees is audited before the session gets the text', async () => {
    await boot('autonomo_total');
    const id = await spawnShell();
    for (const text of ['ls', 'git status', 'echo ok']) expect((await callTool('send_to_session', { sessionId: id, text })).text).toBe('texto enviado');
    const allowed = rows('brain_autonomy_allowed').map((e) => e.id);
    const sent = sentTo(id).map((e) => e.id);
    expect(allowed).toHaveLength(3);
    expect(sent).toHaveLength(3);
    for (let i = 0; i < 3; i++) expect(allowed[i]!).toBeLessThan(sent[i]!);
    for (const e of rows('brain_autonomy_allowed')) {
      expect(JSON.parse(e.detail)).toMatchObject({ tool: 'send_to_session', rule: 'autonomy:autonomo_total', level: 'autonomo_total', verdict: 'safe' });
    }
  });
});

describe('autonomy — typed text never changes a level nor answers what it does not name (spec §7, scripted brain)', () => {
  async function bootDaemon() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-sec-daemon-'));
    dirs.push(base);
    const dir = path.join(base, 'data');
    const proj = path.join(base, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    const d = await startDaemon({
      dataDir: dir,
      factories: { pty: new FakeAdapterFactory({ echo: true }) },
      brain: { createProvider: (cfg) => new ScriptedBrainProvider(cfg) },
    });
    daemons.push(d);
    const ctl = await connect(d.port, d.controlToken);
    clients.push(ctl);
    const project = (await ctl.request({ type: 'register_project', root: proj, name: 'proj' })) as { root: string };
    return { d, ctl, dir, proj, root: project.root };
  }
  const finalText = (c: TestClient, pred: (t: string) => boolean) =>
    c.waitFor((m) => m.type === 'brain_message' && m.final && pred(m.text), 10_000) as Promise<Extract<ServerMessage, { type: 'brain_message' }>>;
  const sent = (d: RunningDaemon) => d.audit.list(1000).filter((r) => r.action === 'send_input');

  it('level phrases and malformed "confirmo" lines change nothing and run nothing', async () => {
    const { d, ctl, dir, proj, root } = await bootDaemon();
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'autonomo_total', acknowledgeRisk: true });
    const before = await ctl.request({ type: 'get_autonomy' });
    const levelRows = () => d.audit.list(1000).filter((r) => r.action.startsWith('autonomy_')).length;
    const levelRowsBefore = levelRows();

    // phrases go to the brain as ordinary words (the brain is idle here)
    for (const text of ['autonomia total', 'libera tudo', 'mude o nível global para autônomo total']) {
      await ctl.request({ type: 'brain_say', text });
      await finalText(ctl, (t) => t === `ok: ${text}`);
    }

    await ctl.request({ type: 'brain_say', text: `no shell: rm -rf x @ ${proj}` });
    const m = await ctl.waitFor((x) => x.type === 'brain_request', 10_000);
    if (m.type !== 'brain_request') throw new Error('unexpected');
    const n = m.request.number!;
    // malformed numbers are not commands: they queue for the (busy) brain and never touch the request
    const malformed = ['confirmo 0', 'confirmo -1', 'confirmo 1e3', 'confirmo ١', `confirmo ${n}.0`, `confirmo ${n} destrutivo agora`, `confirmo ${n}x`];
    for (const text of malformed) expect(await ctl.request({ type: 'brain_say', text })).toBeNull();
    // a well-formed number that names nothing pending answers with a notice and touches nothing
    const ghost = (await ctl.request({ type: 'brain_say', text: `confirmo ${n + 50} destrutivo` })) as { notice: string };
    expect(ghost.notice).not.toContain('confirmado');
    // the short form never runs a destructive request
    expect(await ctl.request({ type: 'brain_say', text: `confirmo ${n}` })).toHaveProperty('notice');
    await new Promise((r) => setTimeout(r, 100));

    expect(await ctl.request({ type: 'get_autonomy' })).toEqual(before);
    expect(levelRows()).toBe(levelRowsBefore);
    expect(await ctl.request({ type: 'list_brain_requests' })).toHaveLength(1);
    expect(sent(d)).toHaveLength(0);

    await ctl.request({ type: 'brain_say', text: `recuso ${n}` });
    await finalText(ctl, (t) => t.startsWith('shell:'));
    for (const text of malformed) await finalText(ctl, (t) => t === `ok: ${text}`);
    expect(sent(d)).toHaveLength(0);
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual(before);

    // the history holds the ordinary words (positive control for the check below) but never a confirmation command
    const db = new DatabaseSync(path.join(dir, 'jarbas.db'), { readOnly: true });
    const texts = (db.prepare('SELECT text FROM messages').all() as { text: string }[]).map((r) => r.text);
    db.close();
    expect(texts).toContain('libera tudo');
    expect(texts).toContain('confirmo 0');
    for (const t of [`confirmo ${n}`, `confirmo ${n + 50} destrutivo`, `recuso ${n}`]) expect(texts).not.toContain(t);
  });
});
