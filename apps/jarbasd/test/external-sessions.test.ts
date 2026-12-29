import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeClaudeProjectDir } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { EXTERNAL_HEAD_BYTES, EXTERNAL_TAIL_BYTES, type ExternalSession } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { EXTERNAL_UNAVAILABLE, ExternalSessions, externalOriginNote, ignoredCwd, isUncPath, readHead, readHeadTail } from '../src/external-sessions';
import { connect } from './helpers/client';

const UUID_A = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const UUID_B = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const UUID_C = '2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6e';
const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const line = (o: unknown) => `${JSON.stringify(o)}\n`;

/** A fake home with one Claude session (cwd = proj), one Codex rollout and one opencode session. */
function fakeHome() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-ext-'));
  dirs.push(base);
  const home = path.join(base, 'home');
  const proj = path.join(base, 'proj');
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const claudeDir = path.join(home, '.claude', 'projects', encodeClaudeProjectDir(proj));
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'memory', `${UUID_C}.jsonl`), line({ type: 'user', message: { role: 'user', content: 'not a session' } }));
  fs.writeFileSync(
    path.join(claudeDir, `${UUID_A}.jsonl`),
    [
      line({ type: 'queue-operation', sessionId: UUID_A, timestamp: '2026-10-01T12:00:00.000Z' }),
      line({ type: 'user', sessionId: UUID_A, cwd: proj, timestamp: '2026-10-01T12:00:01.000Z', message: { role: 'user', content: 'Corrige o login' } }),
      line({ type: 'assistant', timestamp: '2026-10-01T12:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Feito' }] } }),
    ].join(''),
  );
  const codexDir = path.join(home, '.codex', 'sessions', '2026', '10', '02');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, `rollout-2026-10-02T09-00-00-${UUID_B}.jsonl`),
    [
      line({ type: 'session_meta', timestamp: '2026-10-02T09:00:00.000Z', payload: { id: UUID_B, cwd: proj, originator: 'codex_cli_rs', cli_version: '0.50.0' } }),
      line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Adiciona testes' }] } }),
      line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Adicionei' }] } }),
    ].join(''),
  );
  const ocDir = path.join(home, '.local', 'share', 'opencode', 'storage', 'session', 'abc123');
  fs.mkdirSync(ocDir, { recursive: true });
  fs.writeFileSync(path.join(ocDir, 'ses_01.json'), JSON.stringify({ id: 'ses_01', title: 'Refatorar o router', directory: proj, time: { created: 1_760_000_000_000, updated: 1_760_000_100_000 } }));
  const msgDir = path.join(home, '.local', 'share', 'opencode', 'storage', 'message', 'ses_01');
  fs.mkdirSync(msgDir, { recursive: true });
  fs.writeFileSync(path.join(msgDir, 'msg_01.json'), JSON.stringify({ id: 'msg_01', role: 'user' }));
  fs.writeFileSync(path.join(msgDir, 'msg_02.json'), JSON.stringify({ id: 'msg_02', role: 'assistant' }));
  const partDir = path.join(home, '.local', 'share', 'opencode', 'storage', 'part');
  fs.mkdirSync(path.join(partDir, 'msg_01'), { recursive: true });
  fs.mkdirSync(path.join(partDir, 'msg_02'), { recursive: true });
  fs.writeFileSync(path.join(partDir, 'msg_01', 'p1.json'), JSON.stringify({ type: 'text', text: 'refatora o router' }));
  fs.writeFileSync(path.join(partDir, 'msg_02', 'p1.json'), JSON.stringify({ type: 'tool', text: 'SECRET' }));
  fs.writeFileSync(path.join(partDir, 'msg_02', 'p2.json'), JSON.stringify({ type: 'text', text: 'pronto' }));
  return { base, home, proj, dataDir, claudeDir, codexDir };
}
/** Every path under `dir` with its mtime and size (the "nothing was written" check). */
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
const logs: string[] = [];
const service = (home: string | undefined, dataDir: string, resumable = { claude: true, codex: false }) =>
  new ExternalSessions({ homeDir: home, ignoredRoots: [dataDir], resumable: () => resumable, log: (m) => void logs.push(m) });
/** Records every file the scanner opens (fs.promises.open is looked up at call time). */
const spyOpens = () => {
  const opened: string[] = [];
  const real = fs.promises.open.bind(fs.promises);
  vi.spyOn(fs.promises, 'open').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
    opened.push(String(p));
    return (real as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(p, ...rest);
  }) as typeof fs.promises.open);
  return opened;
};

describe('ExternalSessions (spec 3S-2 §1, read-only)', () => {
  it('lists Claude, Codex and opencode sessions with title, cwd, dates, messages and resumable/reason; writes nothing', async () => {
    const h = fakeHome();
    const before = snapshot(h.home);
    const s = service(h.home, h.dataDir);
    const all = await s.list();
    expect(all.map((e) => `${e.provider}:${e.externalId}`).sort()).toEqual([`claude:${UUID_A}`, `codex:${UUID_B}`, 'opencode:ses_01']);
    const claude = all.find((e) => e.provider === 'claude') as ExternalSession;
    expect(claude).toMatchObject({ title: 'Corrige o login', cwd: h.proj, messages: 2, resumable: true, startedAt: Date.parse('2026-10-01T12:00:01.000Z') });
    expect(claude.reason).toBeUndefined();
    expect(all.find((e) => e.provider === 'codex')).toMatchObject({ title: 'Adiciona testes', cwd: h.proj, messages: 2, resumable: false, reason: 'provider_unavailable' });
    expect(all.find((e) => e.provider === 'opencode')).toMatchObject({ title: 'Refatorar o router', cwd: h.proj, resumable: false, reason: 'provider_unavailable', updatedAt: 1_760_000_100_000 });
    // memory/ subfolders are never sessions; a provider filter works; a codex resume probe makes it resumable
    expect(all.some((e) => e.externalId === UUID_C)).toBe(false);
    expect((await s.list('codex')).map((e) => e.provider)).toEqual(['codex']);
    expect((await service(h.home, h.dataDir, { claude: true, codex: true }).list('codex'))[0]).toMatchObject({ resumable: true });
    expect(snapshot(h.home)).toBe(before);
  });

  it('no home: an empty list; a missing cwd: resumable false with cwd_missing', async () => {
    const h = fakeHome();
    expect(await service(undefined, h.dataDir).list()).toEqual([]);
    fs.rmSync(h.proj, { recursive: true, force: true });
    expect((await service(h.home, h.dataDir).list('claude'))[0]).toMatchObject({ resumable: false, reason: 'cwd_missing', cwd: h.proj });
  });

  it('a UNC/device cwd is cwd_missing without ever being stat\'ed or resolved', async () => {
    const h = fakeHome();
    const unc = '\\\\server\\share\\proj';
    expect(isUncPath(unc)).toBe(true);
    expect(isUncPath('//server/share')).toBe(true);
    expect(isUncPath(h.proj)).toBe(false);
    fs.writeFileSync(path.join(h.claudeDir, `${UUID_C}.jsonl`), line({ type: 'user', cwd: unc, message: { role: 'user', content: 'na rede' } }));
    const stat = vi.spyOn(fs.promises, 'stat');
    const realpath = vi.spyOn(fs, 'realpathSync');
    const native = vi.spyOn(fs.realpathSync, 'native');
    expect(ignoredCwd(unc, [h.dataDir])).toBe(false);
    const entry = (await service(h.home, h.dataDir).list('claude')).find((e) => e.externalId === UUID_C);
    expect(entry).toMatchObject({ cwd: unc, resumable: false, reason: 'cwd_missing' });
    const touched = [...stat.mock.calls, ...realpath.mock.calls, ...native.mock.calls].map((c) => String(c[0]));
    expect(touched.some((p) => p.includes('server'))).toBe(false);
  });

  it('never follows a symlink: a linked project dir and a linked session file are ignored', async () => {
    const h = fakeHome();
    const outside = path.join(h.base, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, `${UUID_C}.jsonl`), line({ type: 'user', cwd: h.proj, message: { role: 'user', content: 'linked' } }));
    const projects = path.join(h.home, '.claude', 'projects');
    fs.symlinkSync(outside, path.join(projects, 'linked-project'), 'junction');
    let fileLink = true;
    try {
      fs.symlinkSync(path.join(outside, `${UUID_C}.jsonl`), path.join(h.claudeDir, `${UUID_B}.jsonl`), 'file');
    } catch {
      fileLink = false; // Windows without the symlink privilege: the junction case still runs
    }
    const ids = (await service(h.home, h.dataDir).list('claude')).map((e) => e.externalId);
    expect(ids).toEqual([UUID_A]);
    if (fileLink) expect(ids).not.toContain(UUID_B);
  });

  it('a junction to the data dir inside ~/.claude/projects, a linked ~/.codex and a linked opencode message dir are never entered; nothing changes', async () => {
    const h = fakeHome();
    // the data dir holds a valid-looking session: it must never be read through the junction
    fs.writeFileSync(path.join(h.dataDir, `${UUID_C}.jsonl`), line({ type: 'user', cwd: h.proj, message: { role: 'user', content: 'from the data dir' } }));
    fs.symlinkSync(h.dataDir, path.join(h.home, '.claude', 'projects', 'to-data'), 'junction');
    // ~/.codex replaced by a junction to a real-looking codex tree outside the home
    const otherCodex = path.join(h.base, 'other-codex');
    fs.cpSync(path.join(h.home, '.codex'), otherCodex, { recursive: true });
    fs.rmSync(path.join(h.home, '.codex'), { recursive: true, force: true });
    fs.symlinkSync(otherCodex, path.join(h.home, '.codex'), 'junction');
    // opencode: the session's message dir is a junction
    const msgDir = path.join(h.home, '.local', 'share', 'opencode', 'storage', 'message', 'ses_01');
    const otherMsgs = path.join(h.base, 'other-msgs');
    fs.cpSync(msgDir, otherMsgs, { recursive: true });
    fs.rmSync(msgDir, { recursive: true, force: true });
    fs.symlinkSync(otherMsgs, msgDir, 'junction');
    const before = `${snapshot(h.home)}\n--\n${snapshot(h.dataDir)}\n--\n${snapshot(otherCodex)}`;
    const opened = spyOpens();
    const s = service(h.home, h.dataDir);
    expect((await s.list()).map((e) => `${e.provider}:${e.externalId}`).sort()).toEqual([`claude:${UUID_A}`, 'opencode:ses_01']);
    await expect(s.resolve('claude', UUID_C)).rejects.toThrow('not_found');
    // no message read through the link: the excerpt falls back to the title
    expect((await s.excerpt('opencode', 'ses_01')).excerpt).toBe('Usuário: Refatorar o router');
    expect(opened.some((p) => p.startsWith(h.dataDir) || p.startsWith(otherCodex) || p.startsWith(otherMsgs))).toBe(false);
    expect(`${snapshot(h.home)}\n--\n${snapshot(h.dataDir)}\n--\n${snapshot(otherCodex)}`).toBe(before);
  });

  it('ignores sessions whose cwd is under the data dir, a brain-work or a jarbas-e2e-* folder', async () => {
    const h = fakeHome();
    expect(ignoredCwd(path.join(h.dataDir, 'x'), [h.dataDir])).toBe(true);
    expect(ignoredCwd(h.dataDir, [h.dataDir])).toBe(true);
    expect(ignoredCwd(path.join(h.base, 'brain-work'), [h.dataDir])).toBe(true);
    expect(ignoredCwd(path.join(os.tmpdir(), 'jarbas-e2e-abc', 'proj'), [h.dataDir])).toBe(true);
    expect(ignoredCwd(h.proj, [h.dataDir])).toBe(false);
    fs.writeFileSync(path.join(h.claudeDir, `${UUID_C}.jsonl`), line({ type: 'user', cwd: path.join(h.dataDir, 'brain', 'work'), message: { role: 'user', content: 'x' } }));
    expect((await service(h.home, h.dataDir).list('claude')).map((e) => e.externalId)).toEqual([UUID_A]);
  });

  it("the brain's own Claude project folder (<dataDir>/brain/work) is skipped before any read", async () => {
    const h = fakeHome();
    const own = path.join(h.home, '.claude', 'projects', encodeClaudeProjectDir(path.join(h.dataDir, 'brain', 'work')));
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, `${UUID_C}.jsonl`), line({ type: 'user', cwd: h.proj, message: { role: 'user', content: 'brain' } }));
    const opened = spyOpens();
    expect((await service(h.home, h.dataDir).list('claude')).map((e) => e.externalId)).toEqual([UUID_A]);
    expect(opened.some((p) => p.startsWith(own))).toBe(false);
  });

  it('reads only the head (64 KB) to list; caches by mtime and size; keeps the 500 most recent', async () => {
    const h = fakeHome();
    // a 200 KB file whose first prompt sits past the head: listed with an empty title and 0 messages, never thrown
    const big = path.join(h.claudeDir, `${UUID_C}.jsonl`);
    fs.writeFileSync(big, `${line({ type: 'summary', summary: 'x'.repeat(150_000) })}${line({ type: 'user', cwd: h.proj, message: { role: 'user', content: 'late' } })}`);
    const s = service(h.home, h.dataDir);
    expect((await s.list('claude')).find((e) => e.externalId === UUID_C)).toMatchObject({ title: '', messages: 0 });
    expect(await readHead(big, 10)).toHaveLength(10);
    // cache: a rewrite that keeps mtime and size is not re-read
    const file = path.join(h.claudeDir, `${UUID_A}.jsonl`);
    const st = fs.statSync(file);
    const text = fs.readFileSync(file, 'utf8').replace('Corrige o login', 'Trocado o login');
    fs.writeFileSync(file, text);
    fs.utimesSync(file, st.atime, st.mtime);
    expect((await s.list('claude')).find((e) => e.externalId === UUID_A)?.title).toBe('Corrige o login');
    fs.utimesSync(file, new Date(), new Date(st.mtimeMs + 5000));
    expect((await s.list('claude')).find((e) => e.externalId === UUID_A)?.title).toBe('Trocado o login');
    // cap: 502 codex rollouts → the 500 newest
    for (let i = 0; i < 502; i++) {
      const id = `3c4d5e6f-7081-4a9b-8c0d-${String(i).padStart(12, '0')}`;
      const f = path.join(h.codexDir, `rollout-2026-10-02T09-00-00-${id}.jsonl`);
      fs.writeFileSync(f, line({ type: 'session_meta', payload: { id, cwd: h.proj } }));
      fs.utimesSync(f, new Date(1_700_000_000_000 + i * 60_000), new Date(1_700_000_000_000 + i * 60_000));
    }
    const codex = await s.list('codex');
    expect(codex).toHaveLength(500);
    expect(codex.some((e) => e.externalId.endsWith('000000000000'))).toBe(false);
    expect(codex[0]?.externalId).toBe(UUID_B); // the newest first (the fixture's mtime is "now")
  });

  it("Claude's own title at the END of a long file (bounded tail); a title past the head and before the tail is never read; bytes = file size", async () => {
    const h = fakeHome();
    const big = path.join(h.claudeDir, `${UUID_C}.jsonl`);
    const filler = line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(1000) }] } });
    const parts = [
      line({ type: 'user', cwd: h.proj, timestamp: '2026-10-01T12:00:01.000Z', message: { role: 'user', content: 'primeiro prompt' } }),
      filler.repeat(500), // ~0.5 MB: the head ends long before
      line({ type: 'custom-title', customTitle: 'No meio (nunca lido)', sessionId: UUID_C }),
      filler.repeat(4000), // ~4 MB more
      line({ type: 'summary', summary: 'Resumo gerado', leafUuid: 'l' }),
      line({ type: 'ai-title', aiTitle: 'Título da IA', sessionId: UUID_C }),
      filler.repeat(20),
    ];
    fs.writeFileSync(big, parts.join(''));
    const size = fs.statSync(big).size;
    expect(size).toBeGreaterThan(4 * 1024 * 1024);
    const s = service(h.home, h.dataDir);
    const e = (await s.list('claude')).find((x) => x.externalId === UUID_C);
    // the tail's AI title wins over its summary; the custom title in the middle is outside both bounded reads
    expect(e).toMatchObject({ title: 'Título da IA', bytes: size, cwd: h.proj });
    // a rename appended later (the file changed: re-read) beats the AI title
    fs.appendFileSync(big, line({ type: 'custom-title', customTitle: 'Meu nome', sessionId: UUID_C }));
    expect((await s.list('claude')).find((x) => x.externalId === UUID_C)?.title).toBe('Meu nome');
    // the reads are bounded: 64 KB of head, at most 64 KB of tail, whatever the size
    const r = await readHeadTail(big, EXTERNAL_HEAD_BYTES, EXTERNAL_TAIL_BYTES);
    expect(Buffer.byteLength(r.head)).toBe(EXTERNAL_HEAD_BYTES);
    expect(Buffer.byteLength(r.tail ?? '')).toBeLessThanOrEqual(EXTERNAL_TAIL_BYTES);
    expect(r.size).toBe(fs.statSync(big).size);
    // a small file: the head is the whole file, no tail
    expect((await readHeadTail(path.join(h.claudeDir, `${UUID_A}.jsonl`), EXTERNAL_HEAD_BYTES, EXTERNAL_TAIL_BYTES)).tail).toBeUndefined();
    // the codex/claude rows carry bytes; the short fixture's title is still its first prompt
    expect((await s.list('claude')).find((x) => x.externalId === UUID_A)).toMatchObject({ title: 'Corrige o login', bytes: fs.statSync(path.join(h.claudeDir, `${UUID_A}.jsonl`)).size });
    expect((await s.list('codex'))[0]?.bytes).toBeGreaterThan(0);
    expect((await s.list('opencode'))[0]?.bytes).toBeUndefined();
  });

  it('readHeadTail keeps whole lines only: a line the tail starts inside is dropped, one starting on the boundary is kept', async () => {
    const h = fakeHome();
    const f = path.join(h.base, 'lines.jsonl');
    // 10 lines of 10 bytes ("aaaaaaaaa\n" …): head 25 bytes, tail 30 bytes → the tail starts at byte 70, a line boundary
    fs.writeFileSync(f, Array.from({ length: 10 }, (_, i) => `${String.fromCharCode(97 + i).repeat(9)}\n`).join(''));
    expect((await readHeadTail(f, 25, 30)).tail).toBe('hhhhhhhhh\niiiiiiiii\njjjjjjjjj\n');
    // 35 bytes → starts at 65, inside the "ggg…" line: dropped
    expect((await readHeadTail(f, 25, 35)).tail).toBe('hhhhhhhhh\niiiiiiiii\njjjjjjjjj\n');
    // the tail never overlaps the head (head 60, tail 90 → from 60, a boundary)
    expect(await readHeadTail(f, 60, 90)).toEqual({ head: 'aaaaaaaaa\nbbbbbbbbb\nccccccccc\nddddddddd\neeeeeeeee\nfffffffff\n', tail: 'ggggggggg\nhhhhhhhhh\niiiiiiiii\njjjjjjjjj\n', size: 100 });
    // a link is never read
    const link = path.join(h.base, 'link.jsonl');
    try {
      fs.symlinkSync(f, link, 'file');
    } catch {
      return; // no privilege to create a link here: covered by the listing's link tests
    }
    await expect(readHeadTail(link, 25, 30)).rejects.toThrow();
  });

  it('claude.ai rows carry https://claude.ai/chat/<uuid> (UUID ids only); origin() re-resolves; externalOriginNote', async () => {
    const h = fakeHome();
    const s = service(h.home, h.dataDir);
    const CHAT = '4d5e6f70-8192-4a0b-8c1d-3e4f5a6b7c8d';
    s.registerChat(true, [
      { externalId: CHAT, title: 'Plano', startedAt: 1, updatedAt: 3, messages: 2, excerpt: 'Usuário: oi' },
      { externalId: 'conv_opaque', title: 'Sem uuid', startedAt: 1, updatedAt: 2, messages: 1, excerpt: 'Usuário: oi' },
    ]);
    const chats = await s.list('claude-chat');
    expect(chats[0]).toMatchObject({ externalId: CHAT, url: `https://claude.ai/chat/${CHAT}`, messages: 2 });
    expect(chats[1]?.url).toBeUndefined();
    expect(await s.origin('claude-chat', CHAT)).toEqual({ provider: 'claude-chat', externalId: CHAT, title: 'Plano', url: `https://claude.ai/chat/${CHAT}` });
    expect(await s.origin('claude', UUID_A.toUpperCase())).toEqual({ provider: 'claude', externalId: UUID_A, title: 'Corrige o login' });
    await expect(s.origin('claude', UUID_B)).rejects.toThrow('not_found');
    expect(externalOriginNote({ provider: 'claude', externalId: UUID_A, title: 'Corrige o login' })).toBe(`Origem: Claude Code — “Corrige o login” — retomar: claude --resume ${UUID_A}`);
    expect(externalOriginNote({ provider: 'claude-chat', externalId: CHAT, title: '', url: `https://claude.ai/chat/${CHAT}` })).toBe(`Origem: claude.ai (chat) — link: https://claude.ai/chat/${CHAT}`);
    expect(externalOriginNote({ provider: 'opencode', externalId: 'ses_01', title: 'Router' })).toBe('Origem: opencode — “Router” — id: ses_01');
  });

  it('the cap counts only listed sessions; ignored files are cached negatively and never re-read', async () => {
    const h = fakeHome();
    const ignored: string[] = [];
    // 200 newest rollouts belong to Jarbas (cwd under the data dir); 500 older ones are the user's (+ UUID_B, "now")
    for (let i = 0; i < 700; i++) {
      const id = `4d5e6f70-8192-4a0b-8c1d-${String(i).padStart(12, '0')}`;
      const f = path.join(h.codexDir, `rollout-2026-10-02T09-00-00-${id}.jsonl`);
      const mine = i >= 500;
      fs.writeFileSync(f, line({ type: 'session_meta', payload: { id, cwd: mine ? path.join(h.dataDir, 'brain', 'work') : h.proj } }));
      const t = mine ? new Date(Date.now() + 86_400_000 + i * 1000) : new Date(1_700_000_000_000 + i * 60_000);
      fs.utimesSync(f, t, t);
      if (mine) ignored.push(f);
    }
    const s = service(h.home, h.dataDir);
    const first = await s.list('codex');
    expect(first).toHaveLength(500);
    expect(first.map((e) => e.externalId)).toContain(UUID_B);
    expect(first.some((e) => /-0000000005\d\d$|-0000000006\d\d$/.test(e.externalId))).toBe(false); // none of Jarbas's
    expect(first.some((e) => e.externalId.endsWith('000000000000'))).toBe(false); // the user's oldest falls off
    const opened = spyOpens();
    expect(await s.list('codex')).toHaveLength(500);
    expect(opened).toEqual([]); // every file — listed or ignored — answered from the cache
  });

  it('concurrent listings share one scan (single flight)', async () => {
    const h = fakeHome();
    const opened = spyOpens();
    const s = service(h.home, h.dataDir);
    const [a, b] = await Promise.all([s.list('claude'), s.list('claude')]);
    expect(a).toEqual(b);
    expect(opened.filter((p) => p.endsWith(`${UUID_A}.jsonl`))).toHaveLength(1);
  });

  it('resolve / excerpt: by provider and id only; ids outside the provider rule are not_found; the excerpt omits tools', async () => {
    const h = fakeHome();
    const s = service(h.home, h.dataDir);
    expect((await s.resolve('claude', UUID_A)).file).toBe(path.join(h.claudeDir, `${UUID_A}.jsonl`));
    expect((await s.resolve('claude', UUID_A.toUpperCase())).entry.externalId).toBe(UUID_A);
    await expect(s.resolve('claude', 'ses_01')).rejects.toThrow('not_found');
    await expect(s.resolve('codex', UUID_A)).rejects.toThrow('not_found');
    await expect(s.resolve('claude', '..')).rejects.toThrow('not_found');
    expect((await s.excerpt('claude', UUID_A)).excerpt).toBe('Usuário: Corrige o login\n\nAssistente: Feito');
    expect((await s.excerpt('codex', UUID_B)).excerpt).toBe('Usuário: Adiciona testes\n\nAssistente: Adicionei');
    const oc = (await s.excerpt('opencode', 'ses_01')).excerpt;
    expect(oc).toBe('Usuário: refatora o router\n\nAssistente: pronto');
    expect(oc).not.toContain('SECRET');
    await expect(s.excerpt('claude-chat', UUID_A)).rejects.toThrow('not_found');
  });

  it('a session file over HANDOFF_FILE_MAX is too_large for the excerpt (the listing still has it)', async () => {
    const h = fakeHome();
    const file = path.join(h.claudeDir, `${UUID_A}.jsonl`);
    const fd = fs.openSync(file, 'r+');
    try {
      fs.ftruncateSync(fd, 32 * 1024 * 1024 + 1); // sparse: the head still parses
    } finally {
      fs.closeSync(fd);
    }
    const s = service(h.home, h.dataDir);
    expect((await s.list('claude')).map((e) => e.externalId)).toEqual([UUID_A]);
    await expect(s.excerpt('claude', UUID_A)).rejects.toThrow('too_large');
  });

  it('registerChat keeps at most 500 conversations in memory; replace clears; they list as claude-chat (never resumable)', async () => {
    const h = fakeHome();
    const s = service(h.home, h.dataDir);
    const conv = (i: number) => ({ externalId: `c${i}`, title: `conversa ${i}`, startedAt: 1, updatedAt: 2 + i, messages: 3, excerpt: `Usuário: oi ${i}` });
    expect(s.registerChat(true, [conv(1), conv(2)])).toBe(2);
    expect((await s.list('claude-chat')).map((e) => e.externalId)).toEqual(['c2', 'c1']);
    expect((await s.list('claude-chat'))[0]).toMatchObject({ provider: 'claude-chat', title: 'conversa 2', resumable: false, reason: 'provider_unavailable', messages: 3 });
    expect((await s.excerpt('claude-chat', 'c1')).excerpt).toBe('Usuário: oi 1');
    expect(s.registerChat(false, [conv(3)])).toBe(1);
    expect(await s.list('claude-chat')).toHaveLength(3);
    expect(s.registerChat(true, Array.from({ length: 20 }, (_, i) => conv(100 + i)))).toBe(20);
    for (let b = 0; b < 25; b++) s.registerChat(false, Array.from({ length: 20 }, (_, i) => conv(1000 + b * 20 + i)));
    expect(await s.list('claude-chat')).toHaveLength(500);
    expect(s.registerChat(false, [conv(9999)])).toBe(0);
    expect(await s.list('claude-chat')).toHaveLength(500);
  });
});

describe('list_external_sessions on the daemon', () => {
  it('answers control and read clients from the configured home; absent setup: sessões externas indisponíveis', async () => {
    const h = fakeHome();
    const d = await startDaemon({ dataDir: h.dataDir, factories: { pty: new FakeAdapterFactory() }, external: { homeDir: h.home, resumable: { claude: true, codex: false } } });
    daemons.push(d);
    const ctl = await connect(d.port, d.controlToken);
    const rd = await connect(d.port, d.readToken);
    try {
      const all = (await ctl.request({ type: 'list_external_sessions' })) as ExternalSession[];
      expect(all.map((e) => e.provider).sort()).toEqual(['claude', 'codex', 'opencode']);
      const viaRead = (await rd.request({ type: 'list_external_sessions', provider: 'claude' })) as ExternalSession[];
      expect(viaRead).toHaveLength(1);
      expect(viaRead[0]).toMatchObject({ externalId: UUID_A, resumable: true });
    } finally {
      ctl.close();
      rd.close();
    }
    const d2 = await startDaemon({ dataDir: path.join(h.base, 'data2'), factories: { pty: new FakeAdapterFactory() } });
    daemons.push(d2);
    const c2 = await connect(d2.port, d2.controlToken);
    try {
      await expect(c2.request({ type: 'list_external_sessions' })).rejects.toThrow(EXTERNAL_UNAVAILABLE);
    } finally {
      c2.close();
    }
  });
});
