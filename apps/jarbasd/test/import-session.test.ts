import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeClaudeProjectDir } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { ExternalSession, SessionInfo } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { connect, type TestClient } from './helpers/client';

/** The gate's own answer is what these tests read: an already aborted signal means no card is waited on (the hook is gone), so a rule that leaves the request open answers `ask`. */
const NO_CARD = AbortSignal.abort();
const UUID_A = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const UUID_B = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const UUID_R = '2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6e';
const UUID_H = '3c4d5e6f-7081-4a9b-8c0d-2e3f4a5b6c7f';
const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const claudeFile = (home: string, cwd: string, id: string, prompt: string) => {
  const dir = path.join(home, '.claude', 'projects', encodeClaudeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), [line({ type: 'user', cwd, timestamp: '2026-10-01T12:00:01.000Z', message: { role: 'user', content: prompt } }), line({ type: 'assistant', timestamp: '2026-10-01T12:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })].join(''));
};
/** Every path under `dir` with its mtime and size (the "nothing was written in the home" check). */
function snapshot(dir: string): string {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      const r = `${rel}/${e.name}`;
      const st = fs.lstatSync(p);
      out.push(`${r} ${st.isDirectory() ? 'd' : 'f'} ${st.size} ${Math.round(st.mtimeMs)}`);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(p, r);
    }
  };
  walk(dir, '');
  return out.join('\n');
}

async function boot(resumable = { claude: true, codex: true }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-import-'));
  dirs.push(base);
  const home = path.join(base, 'home');
  const proj = path.join(base, 'proj');
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(proj, { recursive: true });
  claudeFile(home, proj, UUID_A, 'Corrige o login');
  claudeFile(home, path.parse(base).root, UUID_R, 'na raiz do disco');
  claudeFile(home, base, UUID_H, 'na pasta que contém o data dir');
  const codexDir = path.join(home, '.codex', 'sessions', '2026', '10', '02');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, `rollout-2026-10-02T09-00-00-${UUID_B}.jsonl`), [line({ type: 'session_meta', payload: { id: UUID_B, cwd: proj } }), line({ type: 'event_msg', payload: { type: 'user_message', message: 'Adiciona testes' } })].join(''));
  const before = snapshot(home);
  const factory = new FakeAdapterFactory({ silentState: true });
  const d = await startDaemon({ dataDir, factories: { pty: factory }, external: { homeDir: home, resumable } });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  return { base, home, proj, dataDir, d, ctl, factory, homeUnchanged: () => expect(snapshot(home)).toBe(before) };
}
const auditOf = (d: RunningDaemon, action: string) => d.audit.list(1000).filter((e) => e.action === action).map((e) => JSON.parse(e.detail) as Record<string, unknown>);

describe('import_session (spec 3S-2 §1)', () => {
  it('creates a running session with the provider preset, cwd as root, the detected title, resume_state = id; audits session_imported {provider} only', async () => {
    const t = await boot();
    const info = (await t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })) as SessionInfo;
    expect(info).toMatchObject({ kind: 'pty', preset: 'claude', projectRoot: t.proj, title: 'Corrige o login', role: 'worker', status: 'running' });
    expect(t.factory.last().resumedWith).toBe(UUID_A);
    expect(t.factory.last().started).toBe(false);
    expect(t.d.manager.get(info.id)?.status).toBe('running');
    const imported = auditOf(t.d, 'session_imported');
    expect(imported).toEqual([{ provider: 'claude' }]);
    // the spawn_session row says imported; no row of this import carries the title or the cwd
    const spawn = auditOf(t.d, 'spawn_session').at(-1);
    expect(spawn).toMatchObject({ sessionId: info.id, imported: true });
    for (const e of t.d.audit.list(1000).filter((e) => e.action === 'session_imported' || e.action === 'external_refused')) {
      expect(e.detail).not.toContain('Corrige');
      expect(e.detail).not.toContain(path.basename(t.base));
    }
    // the imported session obeys the gate like any other: an unregistered root is "perguntar" → a Bash line asks
    const r = await t.d.manager.hookPreToolUse(info.id, { hook_event_name: 'PreToolUse', session_id: UUID_A, tool_name: 'Bash', tool_input: { command: 'echo oi' }, tool_use_id: 'tu1' }, NO_CARD);
    expect(r.decision).toBe('ask');
    // a custom title wins; the codex one resumes through its own preset
    const codex = (await t.ctl.request({ type: 'import_session', provider: 'codex', externalId: UUID_B, title: 'meu codex' })) as SessionInfo;
    expect(codex).toMatchObject({ preset: 'codex', title: 'meu codex', projectRoot: t.proj });
    expect(t.factory.last().resumedWith).toBe(UUID_B);
    expect(auditOf(t.d, 'session_imported')).toEqual([{ provider: 'claude' }, { provider: 'codex' }]);
    t.homeUnchanged();
  });

  it('refuses with codes: unknown id (not_found), non-resumable provider (provider_unavailable), vanished cwd (cwd_missing); audited external_refused {code}', async () => {
    const t = await boot({ claude: true, codex: false });
    await expect(t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_B })).rejects.toThrow('not_found');
    await expect(t.ctl.request({ type: 'import_session', provider: 'codex', externalId: UUID_B })).rejects.toThrow('provider_unavailable');
    fs.rmSync(t.proj, { recursive: true, force: true });
    const listed = (await t.ctl.request({ type: 'list_external_sessions', provider: 'claude' })) as ExternalSession[];
    expect(listed.find((e) => e.externalId === UUID_A)).toMatchObject({ resumable: false, reason: 'cwd_missing' });
    await expect(t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })).rejects.toThrow('cwd_missing');
    expect(t.d.manager.list()).toEqual([]);
    expect(auditOf(t.d, 'external_refused')).toEqual([{ code: 'not_found' }, { code: 'provider_unavailable' }, { code: 'cwd_missing' }]);
    expect(auditOf(t.d, 'session_imported')).toEqual([]);
    expect(t.factory.created).toEqual([]);
    t.homeUnchanged();
  });

  it('import refuses a cwd that is a filesystem root or holds the data dir: cwd_missing, no row, no audit', async () => {
    const t = await boot();
    const listed = (await t.ctl.request({ type: 'list_external_sessions', provider: 'claude' })) as ExternalSession[];
    // both exist as directories, so the listing calls them resumable; the manager's root rule decides at the import
    expect(listed.find((e) => e.externalId === UUID_R)).toMatchObject({ resumable: true });
    expect(listed.find((e) => e.externalId === UUID_H)).toMatchObject({ resumable: true });
    await expect(t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_R })).rejects.toThrow('cwd_missing');
    await expect(t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_H })).rejects.toThrow('cwd_missing');
    expect(t.d.manager.list()).toEqual([]);
    expect(auditOf(t.d, 'session_imported')).toEqual([]);
    expect(auditOf(t.d, 'spawn_session')).toEqual([]);
    expect(auditOf(t.d, 'external_refused')).toEqual([{ code: 'cwd_missing' }, { code: 'cwd_missing' }]);
    t.homeUnchanged();
  });

  it('an id already continued by an open Jarbas session is refused (busy): the same import twice; allowed again once that session is terminal', async () => {
    const t = await boot();
    const first = (await t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })) as SessionInfo;
    expect(first.status).toBe('running');
    const listed = (await t.ctl.request({ type: 'list_external_sessions', provider: 'claude' })) as ExternalSession[];
    expect(listed.find((e) => e.externalId === UUID_A)?.openInJarbas).toBe(true);
    expect(listed.find((e) => e.externalId === UUID_R)?.openInJarbas).toBeUndefined();
    await expect(t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })).rejects.toThrow('busy');
    expect(t.d.manager.list()).toHaveLength(1);
    expect(t.factory.created).toHaveLength(1);
    expect(auditOf(t.d, 'external_refused')).toEqual([{ code: 'busy' }]);
    expect(auditOf(t.d, 'session_imported')).toEqual([{ provider: 'claude' }]);
    // closed: its resume state no longer holds the id
    await t.d.manager.stop(first.id, 'test', 'user');
    expect(t.d.manager.get(first.id)?.status).toBe('stopped');
    const relisted = (await t.ctl.request({ type: 'list_external_sessions', provider: 'claude' })) as ExternalSession[];
    expect(relisted.find((e) => e.externalId === UUID_A)?.openInJarbas).toBeUndefined();
    const again = (await t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })) as SessionInfo;
    expect(again).toMatchObject({ status: 'running', preset: 'claude' });
    expect(again.id).not.toBe(first.id);
    t.homeUnchanged();
  });

  it('a live spawned worker whose hook reported the id refuses its import (busy); a terminal one does not', async () => {
    const t = await boot();
    t.factory.nextOptions = { hookState: true };
    const spawned = (await t.ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'claude', projectRoot: t.proj, title: 'worker' } })) as SessionInfo;
    // the agent's own hook reports its session id: the manager keeps it as the resume state
    t.d.manager.hookStop(spawned.id, { hook_event_name: 'Stop', session_id: UUID_A });
    await expect(t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })).rejects.toThrow('busy');
    expect(t.d.manager.list()).toHaveLength(1);
    expect(auditOf(t.d, 'external_refused')).toEqual([{ code: 'busy' }]);
    // another id is not affected
    const codex = (await t.ctl.request({ type: 'import_session', provider: 'codex', externalId: UUID_B })) as SessionInfo;
    expect(codex.status).toBe('running');
    await t.d.manager.stop(spawned.id, 'test', 'user');
    const imported = (await t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })) as SessionInfo;
    expect(imported.status).toBe('running');
    expect(auditOf(t.d, 'session_imported')).toEqual([{ provider: 'codex' }, { provider: 'claude' }]);
    t.homeUnchanged();
  });

  it('a resume that fails leaves an error row and is not audited as session_imported', async () => {
    const t = await boot();
    t.factory.nextOptions = { failResume: true, silentState: true };
    const info = (await t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })) as SessionInfo;
    expect(info.status).toBe('error');
    expect(auditOf(t.d, 'session_imported')).toEqual([]);
    expect(auditOf(t.d, 'spawn_session').at(-1)).toMatchObject({ sessionId: info.id, imported: true });
    // the error row is terminal: the same id can be imported again
    const again = (await t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })) as SessionInfo;
    expect(again.status).toBe('running');
    expect(auditOf(t.d, 'session_imported')).toEqual([{ provider: 'claude' }]);
  });

  it('a read client cannot import', async () => {
    const t = await boot();
    const rd = await connect(t.d.port, t.d.readToken);
    clients.push(rd);
    await expect(rd.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })).rejects.toThrow('forbidden');
    expect(t.d.manager.list()).toEqual([]);
  });
});

describe('the external origin is kept (resume key, title, claude.ai link)', () => {
  const CHAT = '4d5e6f70-8192-4a0b-8c1d-3e4f5a6b7c8d';
  const conv = { externalId: CHAT, title: 'Plano de estudos', startedAt: 1, updatedAt: 2, messages: 9, excerpt: 'Usuário: oi' };

  it('import_session stores it with the session: listed, and still there after a daemon restart', async () => {
    const t = await boot();
    const info = (await t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_A })) as SessionInfo;
    const origin = { provider: 'claude', externalId: UUID_A, title: 'Corrige o login' };
    expect(info.externalOrigin).toEqual(origin);
    expect(((await t.ctl.request({ type: 'list_sessions' })) as SessionInfo[]).find((s) => s.id === info.id)?.externalOrigin).toEqual(origin);
    await t.d.shutdown();
    daemons.splice(daemons.indexOf(t.d), 1);
    const d2 = await startDaemon({ dataDir: t.dataDir, factories: { pty: new FakeAdapterFactory({ silentState: true }) }, external: { homeDir: t.home, resumable: { claude: true, codex: true } } });
    daemons.push(d2);
    const c2 = await connect(d2.port, d2.controlToken);
    clients.push(c2);
    expect(((await c2.request({ type: 'list_sessions' })) as SessionInfo[]).find((s) => s.id === info.id)?.externalOrigin).toEqual(origin);
    t.homeUnchanged();
  });

  it('spawn_session with an origin (a hand-off): the daemon re-resolves it — the claude.ai link included; one no longer resolvable spawns without it', async () => {
    const t = await boot();
    await t.ctl.request({ type: 'register_chat_export', replace: true, conversations: [conv] });
    const spec = { kind: 'pty' as const, preset: 'claude', projectRoot: t.proj, title: 'Plano de estudos' };
    const info = (await t.ctl.request({ type: 'spawn_session', spec, origin: { provider: 'claude-chat', externalId: CHAT } })) as SessionInfo;
    expect(info.externalOrigin).toEqual({ provider: 'claude-chat', externalId: CHAT, title: 'Plano de estudos', url: `https://claude.ai/chat/${CHAT}` });
    // the export re-imported (replace) without that conversation: the session still opens, with no origin; audited by code
    await t.ctl.request({ type: 'register_chat_export', replace: true, conversations: [] });
    const gone = (await t.ctl.request({ type: 'spawn_session', spec, origin: { provider: 'claude-chat', externalId: CHAT } })) as SessionInfo;
    expect(gone.status).not.toBe('error');
    expect(gone.externalOrigin).toBeUndefined();
    expect(t.d.manager.get(gone.id)?.externalOrigin).toBeUndefined();
    expect(auditOf(t.d, 'external_refused').at(-1)).toEqual({ code: 'not_found' });
    // a JSONL that is not (or no longer) listed: the same
    const moved = (await t.ctl.request({ type: 'spawn_session', spec, origin: { provider: 'claude', externalId: UUID_B } })) as SessionInfo;
    expect(moved.externalOrigin).toBeUndefined();
    expect(auditOf(t.d, 'external_refused')).toHaveLength(2);
    // import_session still needs the session itself
    await expect(t.ctl.request({ type: 'import_session', provider: 'claude', externalId: UUID_B })).rejects.toThrow('not_found');
    // without an origin: as before
    expect(((await t.ctl.request({ type: 'spawn_session', spec })) as SessionInfo).externalOrigin).toBeUndefined();
  });

  it('a hand-off summary (spawn_session with an origin and an initial prompt) is audited by size only; a plain prompt keeps its text', async () => {
    const t = await boot();
    await t.ctl.request({ type: 'register_chat_export', replace: true, conversations: [conv] });
    const secret = 'resumo secreto da conversa externa';
    const spec = { kind: 'pty' as const, preset: 'claude', projectRoot: t.proj, title: 'Plano de estudos', initialPrompt: secret };
    const info = (await t.ctl.request({ type: 'spawn_session', spec, origin: { provider: 'claude-chat', externalId: CHAT } })) as SessionInfo;
    const sent = auditOf(t.d, 'send_input').filter((d) => d.sessionId === info.id);
    expect(sent).toEqual([expect.objectContaining({ sessionId: info.id, chars: secret.length })]);
    expect(sent[0]).not.toHaveProperty('text');
    expect(JSON.stringify(t.d.audit.list(1000))).not.toContain('secreto');
    // "Nova sessão" with a prompt (no origin) is the user's own text and keeps being audited as typed
    const plain = (await t.ctl.request({ type: 'spawn_session', spec: { ...spec, initialPrompt: 'olá' } })) as SessionInfo;
    expect(auditOf(t.d, 'send_input').filter((d) => d.sessionId === plain.id)).toEqual([expect.objectContaining({ text: 'olá' })]);
  });

  it('create_task with an origin: the first user note says where it came from and how to get back (command or link)', async () => {
    const t = await boot();
    await t.ctl.request({ type: 'register_chat_export', replace: true, conversations: [conv] });
    const notesOf = async (id: number) => ((await t.ctl.request({ type: 'get_task', id })) as { notes: { author: string; text: string }[] }).notes.map((n) => [n.author, n.text]);
    const a = (await t.ctl.request({ type: 'create_task', title: 'Login', notes: ['Objetivo: login'], origin: { provider: 'claude', externalId: UUID_A } })) as { id: number };
    expect((await notesOf(a.id)).slice(1)).toEqual([
      ['user', `Origem: Claude Code — “Corrige o login” — retomar: claude --resume ${UUID_A}`],
      ['user', 'Objetivo: login'],
    ]);
    const b = (await t.ctl.request({ type: 'create_task', title: 'Estudos', origin: { provider: 'claude-chat', externalId: CHAT } })) as { id: number };
    expect((await notesOf(b.id)).slice(1)).toEqual([['user', `Origem: claude.ai (chat) — “Plano de estudos” — link: https://claude.ai/chat/${CHAT}`]]);
    const c = (await t.ctl.request({ type: 'create_task', title: 'Testes', origin: { provider: 'codex', externalId: UUID_B } })) as { id: number };
    expect((await notesOf(c.id)).slice(1)).toEqual([['user', `Origem: Codex — “Adiciona testes” — retomar: codex resume ${UUID_B}`]]);
    // an origin no longer resolvable: the task is created anyway, without the Origem note; the refusal audited by code
    const d = (await t.ctl.request({ type: 'create_task', title: 'x', notes: ['n'], origin: { provider: 'claude-chat', externalId: 'nope' } })) as { id: number };
    expect((await notesOf(d.id)).slice(1)).toEqual([['user', 'n']]);
    expect(auditOf(t.d, 'external_refused').at(-1)).toEqual({ code: 'not_found' });
    t.homeUnchanged();
  });
});
