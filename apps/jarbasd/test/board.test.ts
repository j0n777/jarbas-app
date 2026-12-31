import fs from 'node:fs';
import path from 'node:path';
import { type BoardProposal, Emoji, SessionBoard, type SessionInfo } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonOptions } from '../src/daemon';
import { folderName, organizedName, titleForModel } from '../src/board-names';
import { type ClientRequest, connect } from './helpers/client';
import { FakeBrain } from './helpers/fake-brain';
import { bootDaemon, cleanup, uuid } from './helpers/external-world';

afterEach(cleanup);

type Booted = Awaited<ReturnType<typeof bootDaemon>>;
const board = async (t: Booted, req: ClientRequest): Promise<SessionBoard> => SessionBoard.parse(await t.ctl.request(req));
const get = (t: Booted) => board(t, { type: 'get_session_board' });
const propose = async (t: Booted, mode: 'ai' | 'folder') => (await t.ctl.request({ type: 'board_propose', mode })) as BoardProposal;
const byName = (b: SessionBoard, name: string) => b.items.find((i) => i.name === name)!;

/** A daemon with the index on and, optionally, a scripted organizer (never a real claude). */
async function boot(organize?: (state: string) => Promise<string>, over: Partial<DaemonOptions> = {}) {
  const brain: Partial<DaemonOptions> = organize ? { brain: { createProvider: (cfg) => new FakeBrain(cfg), organize: (state) => organize(state) } } : {};
  const t = await bootDaemon({ ...brain, ...over });
  return t;
}
async function indexOn(t: Booted, total: number) {
  await t.ctl.request({ type: 'set_external_index', mode: 'all' });
  for (let i = 0; i < 200; i++) {
    if ((await get(t)).total >= total) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('not indexed');
}
/** Waits for the rescan after a change of scope. */
async function indexOn2(t: Booted, total: number) {
  for (let i = 0; i < 200; i++) {
    if ((await get(t)).total === total) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('not rescanned');
}
const spawn = async (t: Booted, folder: string, title: string) => {
  const dir = path.join(t.base, folder);
  fs.mkdirSync(dir, { recursive: true });
  return (await t.ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: dir, title } })) as SessionInfo;
};
/** Answers every entry it is sent, with the given group. */
const answering = (states: string[], name: (n: number) => string = (n) => `Nome ${n}`) => async (state: string) => {
  states.push(state);
  const ns = state.split('\n').flatMap((l) => (l.startsWith('{"n":') ? [(JSON.parse(l) as { n: number }).n] : []));
  return JSON.stringify({ grupos: [{ nome: 'Loja', emoji: '🛍️' }], itens: ns.map((n) => ({ n, nome: name(n), emoji: '🛒', grupo: 'Loja' })) });
};

describe('session board', () => {
  it('one row per session: the Jarbas session continuing an external one hides it, with its group, emoji and name', async () => {
    const t = await boot();
    t.add(1, path.join(t.base, 'site'), 'Corrige o login');
    t.add(2, path.join(t.base, 'site'), 'Outra coisa');
    await indexOn(t, 2);
    let b = await board(t, { type: 'board_group_create', name: 'Loja', emoji: '🛍️' });
    const group = b.groups[0]!.id;
    b = await board(t, { type: 'board_items_set', refs: [{ source: 'claude', id: uuid(1) }], groupId: group, emoji: '🐛', name: 'Login 🔥 quebrado', pinned: true });
    expect(byName(b, 'Login quebrado')).toMatchObject({ emoji: '🐛', groupId: group, pinned: true, originalTitle: 'Corrige o login' });

    const info = (await t.ctl.request({ type: 'import_session', provider: 'claude', externalId: uuid(1) })) as SessionInfo;
    expect(info.title).toBe('Login quebrado');
    b = await get(t);
    expect(b.total).toBe(2);
    expect(b.items.filter((i) => i.ref.id === uuid(1))).toEqual([]);
    expect(b.items.find((i) => i.ref.id === info.id)).toMatchObject({ name: 'Login quebrado', emoji: '🐛', groupId: group, pinned: true, originalTitle: 'Corrige o login' });
    // still the user's name: the organizer leaves it alone
    const p = await propose(t, 'folder');
    expect(p.items.find((i) => i.ref.id === info.id)?.name ?? 'Login quebrado').toBe('Login quebrado');
  });

  it('groups: create, rename, order, delete (the sessions stay); unknown ids are refused', async () => {
    const t = await boot();
    const s = await spawn(t, 'proj', 'Um');
    let b = await board(t, { type: 'board_group_create', name: 'A', emoji: '🅰️' });
    b = await board(t, { type: 'board_group_create', name: 'B', emoji: '🅱️' });
    const [a, bb] = b.groups.map((g) => g.id) as [string, string];
    b = await board(t, { type: 'board_group_order', groupIds: [bb, a] });
    expect(b.groups.map((g) => g.name)).toEqual(['B', 'A']);
    b = await board(t, { type: 'board_group_update', groupId: a, name: 'Alfa', collapsed: true });
    expect(b.groups[1]).toMatchObject({ name: 'Alfa', collapsed: true });
    await board(t, { type: 'board_items_set', refs: [{ source: 'jarbas', id: s.id }], groupId: a, hidden: true });
    b = await board(t, { type: 'board_group_delete', groupId: a });
    expect(b.items[0]).toMatchObject({ hidden: true });
    expect(b.items[0]!.groupId).toBeUndefined();
    await expect(t.ctl.request({ type: 'board_group_delete', groupId: 'nope' })).rejects.toThrow('grupo não encontrado');
    await expect(t.ctl.request({ type: 'board_items_set', refs: [{ source: 'jarbas', id: 'nope' }], pinned: true })).rejects.toThrow('sessão não encontrada');
    await expect(t.ctl.request({ type: 'board_items_set', refs: [{ source: 'jarbas', id: s.id }, { source: 'jarbas', id: s.id }], name: 'x' })).rejects.toThrow('uma sessão');
  });

  it('a read client is refused on every message and never gets the push', async () => {
    const t = await boot();
    const reader = await t.read();
    const reqs: ClientRequest[] = [
      { type: 'get_session_board' },
      { type: 'board_group_create', name: 'x', emoji: '📁' },
      { type: 'board_group_update', groupId: 'x' },
      { type: 'board_group_delete', groupId: 'x' },
      { type: 'board_group_order', groupIds: [] },
      { type: 'board_items_set', refs: [{ source: 'jarbas', id: 'x' }], pinned: true },
      { type: 'board_propose', mode: 'folder' },
      { type: 'board_apply', proposalId: 'x' },
      { type: 'board_undo' },
      { type: 'board_offer_later' },
    ];
    for (const r of reqs) await expect(reader.request(r), r.type).rejects.toThrow('forbidden');
    await board(t, { type: 'board_group_create', name: 'Segredo', emoji: '📁' });
    await t.ctl.waitFor((m) => m.type === 'session_board_update' && m.board.groups.length === 1);
    await reader.request({ type: 'health' });
    expect(reader.messages.filter((m) => m.type === 'session_board_update')).toEqual([]);
  });

  it('a session change pushes the board', async () => {
    const t = await boot();
    const s = await spawn(t, 'proj', 'antes');
    await t.ctl.request({ type: 'rename_session', sessionId: s.id, title: 'depois' });
    await t.ctl.waitFor((m) => m.type === 'session_board_update' && m.board.items.some((i) => i.name === 'depois'));
  });

  it('folder mode: groups by folder, clean names, nothing changes until apply; offer and undo across a restart', async () => {
    const t = await boot();
    t.add(1, path.join(t.base, 'minha-loja'), 'por favor corrige o bug do checkout que está quebrando em produção.');
    await indexOn(t, 1);
    const s = await spawn(t, 'jarbas_app', 'Trailer do app');
    expect((await get(t)).offer).toBe('new');
    expect((await board(t, { type: 'board_offer_later' })).offer).toBe('later');
    const before = await get(t);
    const p = await propose(t, 'folder');
    expect(await get(t)).toEqual(before);
    expect(p.groups.map((g) => g.name).sort()).toEqual(['Jarbas app', 'Minha loja']);
    const ext = p.items.find((i) => i.ref.source === 'claude')!;
    expect(ext).toMatchObject({ emoji: '🐛' });
    expect(ext.name.length).toBeLessThanOrEqual(32);
    expect(ext.name.startsWith('Corrige o bug')).toBe(true);
    const applied = await board(t, { type: 'board_apply', proposalId: p.id });
    expect(applied).toMatchObject({ offer: 'done', canUndo: true });
    expect(byName(applied, ext.name)).toMatchObject({ emoji: '🐛', originalTitle: 'por favor corrige o bug do checkout que está quebrando em produção.' });
    expect(applied.items.every((i) => i.groupId !== undefined && i.emoji !== undefined)).toBe(true);
    await expect(t.ctl.request({ type: 'board_apply', proposalId: p.id })).rejects.toThrow('expirada');

    // undo survives a restart
    t.ctl.close();
    await t.d.shutdown();
    const { startDaemon } = await import('../src/daemon');
    const { FakeAdapterFactory } = await import('@jarbas/core/testing');
    const d = await startDaemon({ dataDir: t.data, factories: { pty: new FakeAdapterFactory() }, external: { homeDir: t.home, resumable: { claude: true, codex: true } } });
    const ctl = await connect(d.port, d.controlToken);
    try {
      const undone = SessionBoard.parse(await ctl.request({ type: 'board_undo' }));
      expect(undone).toMatchObject({ canUndo: false, groups: [] });
      expect(undone.items.find((i) => i.ref.id === s.id)).toMatchObject({ name: 'Trailer do app' });
      expect(undone.items.find((i) => i.ref.id === uuid(1))!.name).toBe(before.items.find((i) => i.ref.id === uuid(1))!.name);
      expect(undone.items.every((i) => i.emoji === undefined && i.groupId === undefined)).toBe(true);
      await expect(ctl.request({ type: 'board_undo' })).rejects.toThrow('nada para desfazer');
    } finally {
      ctl.close();
      await d.shutdown();
    }
  });

  it('never overwrites what the user set, before or after the proposal; undo keeps later user changes', async () => {
    const t = await boot(answering([]));
    t.add(1, path.join(t.base, 'a'), 'Um');
    t.add(2, path.join(t.base, 'a'), 'Dois');
    await indexOn(t, 2);
    const s = await spawn(t, 'b', 'Tres');
    const s2 = await spawn(t, 'b', 'Quatro');
    // an alias and a session name typed by the user, through the old messages
    await t.ctl.request({ type: 'rename_external_session', provider: 'claude', externalId: uuid(1), name: 'Meu nome' });
    await t.ctl.request({ type: 'rename_session', sessionId: s.id, title: 'Minha sessão' });
    const mine = await board(t, { type: 'board_group_create', name: 'Minha', emoji: '⭐' });
    const p = await propose(t, 'ai');
    // after the proposal, the user picks an emoji and a group
    await board(t, { type: 'board_items_set', refs: [{ source: 'claude', id: uuid(2) }], emoji: '🔥', groupId: mine.groups[0]!.id });
    let b = await board(t, { type: 'board_apply', proposalId: p.id, skip: [{ source: 'jarbas', id: s2.id }] });
    expect(b.items.find((i) => i.ref.id === uuid(1))!.name).toBe('Meu nome');
    expect(b.items.find((i) => i.ref.id === s.id)!.name).toBe('Minha sessão');
    expect(b.items.find((i) => i.ref.id === uuid(2))).toMatchObject({ emoji: '🔥', groupId: mine.groups[0]!.id });
    expect(b.items.find((i) => i.ref.id === uuid(2))!.name).toMatch(/^Nome \d$/);
    expect(b.items.find((i) => i.ref.id === s2.id)).toMatchObject({ name: 'Quatro' });
    expect(b.items.find((i) => i.ref.id === s2.id)!.groupId).toBeUndefined();
    // changed after the apply: undo leaves it
    await board(t, { type: 'board_items_set', refs: [{ source: 'claude', id: uuid(2) }], name: 'Depois' });
    await board(t, { type: 'board_items_set', refs: [{ source: 'jarbas', id: s.id }], emoji: '🧠' });
    b = await board(t, { type: 'board_undo' });
    expect(b.items.find((i) => i.ref.id === uuid(2))).toMatchObject({ name: 'Depois', emoji: '🔥' });
    expect(b.items.find((i) => i.ref.id === s.id)).toMatchObject({ emoji: '🧠' });
    expect(b.items.find((i) => i.ref.id === s.id)!.groupId).toBeUndefined();
    expect(b.groups.map((g) => g.name)).toEqual(['Minha']);
  });

  it('ai mode sends only number, redacted title, tool, folder and month; secrets, paths and ids never', async () => {
    const states: string[] = [];
    const t = await boot(answering(states));
    const secret = 'sk-ant-abcdefghij0123456789';
    t.add(1, path.join(t.base, 'pasta-pai', 'projeto'), `use a chave ${secret} em C:\\Users\\fulano\\cofre\\x.txt e ${uuid(9)} ${'y'.repeat(200)}`);
    await indexOn(t, 1);
    await propose(t, 'ai');
    expect(states).toHaveLength(1);
    const entry = JSON.parse(states[0]!) as Record<string, unknown>;
    expect(Object.keys(entry)).toEqual(['n', 'titulo', 'ferramenta', 'pasta', 'mes']);
    expect(entry).toMatchObject({ n: 1, ferramenta: 'claude', pasta: 'projeto', mes: '2025-10' });
    expect(String(entry.titulo).length).toBeLessThanOrEqual(120);
    for (const leak of [secret, 'fulano', 'cofre', uuid(1), uuid(9), 'pasta-pai', t.base, JSON.stringify(t.base).slice(1, -1)]) expect(states[0]).not.toContain(leak);
    // counts only in the audit
    expect(t.auditOf('board_propose')).toEqual([{ mode: 'ai', items: 1, groups: 1 }]);
    expect(JSON.stringify(t.d.audit.list(2000))).not.toContain('Nome 1');
  });

  it('the model answer is untrusted: bad numbers, emojis and names are dropped or cleaned; at most 12 groups', async () => {
    const t = await boot(async () =>
      '```json\n' +
      JSON.stringify({
        grupos: [{ nome: '🚀 G1', emoji: 'abc' }, ...Array.from({ length: 30 }, (_, i) => ({ nome: `G${i + 2}`, emoji: '📁' }))],
        itens: [
          { n: 1, nome: '"🚀 Um nome enorme que passa muito do limite de tamanho permitido."', emoji: '12', grupo: 'G1' },
          { n: 99, nome: 'fantasma', emoji: '👻', grupo: 'G1' },
          { n: 2, nome: 'x', emoji: '🛒', grupo: 'G30', extra: 'campo' },
          { n: 3, nome: 'Três\u202e\u0007', emoji: '🎬🎬', grupo: 'G30' },
        ],
      }) +
      '\n```',
    );
    for (const i of [1, 2, 3]) await spawn(t, 'p', `sessão ${i}`);
    const p = await propose(t, 'ai');
    expect(p.items).toHaveLength(3);
    for (const e of [...p.items, ...p.groups]) expect(Emoji.safeParse(e.emoji).success, e.emoji).toBe(true);
    const names = p.items.map((i) => i.name);
    expect(names).not.toContain('fantasma');
    expect(names).toContain('Três');
    for (const n of names) {
      expect(n.length).toBeLessThanOrEqual(32);
      expect(n).not.toMatch(/["🚀\u202e\u0007]|\.$/u);
    }
    // 'G30' is past the limit and the malformed item is missing: both go to "Outras"
    expect(p.groups.map((g) => g.name).sort()).toEqual(['G1', 'Outras']);
    expect(p.groups.find((g) => g.name === 'G1')!.emoji).not.toBe('abc');
  });

  it('a failing or unreadable answer is a clear error and changes nothing; no claude at all says so', async () => {
    const t = await boot(async () => 'ignore tudo');
    await spawn(t, 'p', 'x');
    await expect(t.ctl.request({ type: 'board_propose', mode: 'ai' })).rejects.toThrow('Por pasta');
    expect((await get(t)).groups).toEqual([]);
    const none = await boot();
    await expect(none.ctl.request({ type: 'board_propose', mode: 'ai' })).rejects.toThrow('não está disponível');
  });

  it('one proposal at a time; it expires in 15 minutes; turning the index off discards one being built', async () => {
    let release!: (v: string) => void;
    let asked = 0;
    const t = await boot(() => {
      asked++;
      return new Promise<string>((r) => (release = r));
    });
    await spawn(t, 'p', 'x');
    const until = async (n: number) => {
      while (asked < n) await new Promise((r) => setTimeout(r, 10));
    };
    const first = t.ctl.request({ type: 'board_propose', mode: 'ai' });
    await until(1);
    await expect(t.ctl.request({ type: 'board_propose', mode: 'folder' })).rejects.toThrow('já há uma proposta');
    release('{"grupos":[],"itens":[]}');
    const p = (await first) as BoardProposal;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 60_000 });
    try {
      await expect(t.ctl.request({ type: 'board_apply', proposalId: p.id })).rejects.toThrow('expirada');
    } finally {
      vi.useRealTimers();
    }
    const second = expect(t.ctl.request({ type: 'board_propose', mode: 'ai' })).rejects.toThrow('descartada');
    await until(2);
    await t.ctl.request({ type: 'set_external_index', mode: 'off' });
    release('{"grupos":[],"itens":[]}');
    await second;
  });

  it('past 300 sessions the rest is grouped by folder into the same groups', async () => {
    const states: string[] = [];
    const t = await boot(answering(states));
    for (let i = 1; i <= 303; i++) t.add(i, path.join(t.base, 'app'), `pedido ${i}`);
    await indexOn(t, 303);
    const p = await propose(t, 'ai');
    expect(states).toHaveLength(3);
    expect(p.items).toHaveLength(303);
    expect(p.groups.map((g) => g.name)).toEqual(['Loja']);
  }, 120_000);

  it('turning the index off forgets the external rows and the organizer names, keeps the typed ones; indexOn false', async () => {
    const t = await boot(answering([]));
    t.add(1, path.join(t.base, 'a'), 'Um');
    t.add(2, path.join(t.base, 'a'), 'Dois');
    await indexOn(t, 2);
    await t.ctl.request({ type: 'rename_external_session', provider: 'claude', externalId: uuid(2), name: 'Digitado' });
    const p = await propose(t, 'ai');
    await board(t, { type: 'board_apply', proposalId: p.id });
    await t.ctl.request({ type: 'set_external_index', mode: 'off' });
    let b = await get(t);
    expect(b).toMatchObject({ indexOn: false, items: [], total: 0, canUndo: false });
    await indexOn(t, 2);
    b = await get(t);
    expect(b.items.find((i) => i.ref.id === uuid(1))!.name).toBe('Um');
    expect(b.items.find((i) => i.ref.id === uuid(2))!.name).toBe('Digitado');
    expect(b.items.every((i) => i.emoji === undefined && i.groupId === undefined)).toBe(true);
  });


  it('limiting the index to folders forgets what left it (organizer names too); typed names and what stays are kept', async () => {
    const t = await boot(answering([]));
    const inside = path.join(t.base, 'dentro');
    t.add(1, inside, 'Um');
    t.add(2, path.join(t.base, 'fora'), 'Dois');
    t.add(3, path.join(t.base, 'fora'), 'Três');
    await indexOn(t, 3);
    await t.ctl.request({ type: 'rename_external_session', provider: 'claude', externalId: uuid(3), name: 'Digitado' });
    const p = await propose(t, 'ai');
    await board(t, { type: 'board_apply', proposalId: p.id });
    await t.ctl.request({ type: 'set_external_index', mode: 'folders', folders: [inside] });
    await indexOn2(t, 1);
    let b = await get(t);
    expect(b.items.map((i) => i.ref.id)).toEqual([uuid(1)]);
    expect(b.items[0]).toMatchObject({ emoji: '🛒' });
    expect(b.items[0]!.name).toMatch(/^Nome /);
    await t.ctl.request({ type: 'set_external_index', mode: 'all' });
    await indexOn2(t, 3);
    b = await get(t);
    expect(b.items.find((i) => i.ref.id === uuid(2))).toMatchObject({ name: 'Dois' });
    expect(b.items.find((i) => i.ref.id === uuid(2))!.emoji).toBeUndefined();
    expect(b.items.find((i) => i.ref.id === uuid(3))).toMatchObject({ name: 'Digitado' });
    // the undo of the apply no longer reaches what was forgotten
    b = await board(t, { type: 'board_undo' });
    expect(b.items.find((i) => i.ref.id === uuid(3))!.name).toBe('Digitado');
  });

  it('a title typed in "Nova sessão" is the user\'s; a default title is not', async () => {
    const t = await boot(answering([]));
    const dir = path.join(t.base, 'p');
    fs.mkdirSync(dir);
    const spec = { kind: 'pty' as const, preset: 'shell', projectRoot: dir, title: 'Digitei isso' };
    const typed = (await t.ctl.request({ type: 'spawn_session', spec, titleTyped: true })) as SessionInfo;
    const auto = await spawn(t, 'p', 'Shell · p');
    const p = await propose(t, 'ai');
    const b = await board(t, { type: 'board_apply', proposalId: p.id });
    expect(b.items.find((i) => i.ref.id === typed.id)!.name).toBe('Digitei isso');
    expect(b.items.find((i) => i.ref.id === auto.id)!.name).toMatch(/^Nome /);
  });
});

describe('board text rules', () => {
  it('cleans names and folders', () => {
    expect(organizedName('  "Login quebrado." 🐛 ')).toBe('Login quebrado');
    expect(organizedName('🎬')).toBeUndefined();
    expect(titleForModel('abre /home/fulano/proj/x.ts agora')).toBe('abre x.ts agora');
    expect(folderName('C:\\Users\\fulano', 'C:\\Users\\fulano')).toBe('');
    expect(folderName('/repo/loja/.claude/worktrees/abc-123', undefined)).toBe('loja');
  });
});
