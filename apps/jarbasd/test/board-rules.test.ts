import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BRAIN_TOOLS } from '@jarbas/brain';
import { type BoardProposal, type ExternalSession, SessionBoard, type SessionInfo } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { groupEmoji, itemEmoji } from '../src/board-names';
import type { DaemonOptions } from '../src/daemon';
import type { ClientRequest } from './helpers/client';
import { bootDaemon, cleanup, uuid } from './helpers/external-world';
import { FakeBrain } from './helpers/fake-brain';

/* One test per binding rule of the session board that board.test.ts does not already pin on its own. */
afterEach(cleanup);

type Booted = Awaited<ReturnType<typeof bootDaemon>>;
const board = async (t: Booted, req: ClientRequest): Promise<SessionBoard> => SessionBoard.parse(await t.ctl.request(req));
const get = (t: Booted) => board(t, { type: 'get_session_board' });
const propose = async (t: Booted, mode: 'ai' | 'folder') => (await t.ctl.request({ type: 'board_propose', mode })) as BoardProposal;
const apply = async (t: Booted, mode: 'ai' | 'folder') => board(t, { type: 'board_apply', proposalId: (await propose(t, mode)).id });
const item = (b: SessionBoard, id: string) => b.items.find((i) => i.ref.id === id)!;

let asked = 0;
const states: string[] = [];
/** A scripted organizer: every entry goes to "Loja" as `<prefix> <n>`. */
const boot = (prefix = 'Nome') => {
  asked = 0;
  states.length = 0;
  const organize = async (state: string) => {
    asked++;
    states.push(state);
    const ns = state.split('\n').flatMap((l) => (l.startsWith('{"n":') ? [(JSON.parse(l) as { n: number }).n] : []));
    return JSON.stringify({ grupos: [{ nome: 'Loja', emoji: '🛍️' }], itens: ns.map((n) => ({ n, nome: `${prefix} ${n}`, emoji: '🛒', grupo: 'Loja' })) });
  };
  const over: Partial<DaemonOptions> = { brain: { createProvider: (cfg) => new FakeBrain(cfg), organize } };
  return bootDaemon(over);
};
const indexOn = async (t: Booted, total: number) => {
  await t.ctl.request({ type: 'set_external_index', mode: 'all' });
  for (let i = 0; i < 200 && (await get(t)).total < total; i++) await new Promise((r) => setTimeout(r, 50));
};
const spawn = async (t: Booted, title: string, preset = 'shell') => {
  const dir = path.join(t.base, 'proj');
  fs.mkdirSync(dir, { recursive: true });
  return (await t.ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset, projectRoot: dir, title } })) as SessionInfo;
};
const sql = (t: Booted, statement: string) => {
  const db = new DatabaseSync(path.join(t.data, 'jarbas.db'));
  db.exec(`PRAGMA busy_timeout = 5000; ${statement}`);
  db.close();
};

describe('session board rules', () => {
  it('a session that only has the external origin (hand-off) hides the external row', async () => {
    const t = await boot();
    t.add(1, path.join(t.base, 'a'), 'Um');
    await indexOn(t, 1);
    const dir = path.join(t.base, 'a');
    const s = (await t.ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: dir, title: 'Continuação' }, origin: { provider: 'claude', externalId: uuid(1) } })) as SessionInfo;
    expect((await get(t)).items.map((i) => i.ref.id)).toEqual([s.id]);
  });

  it('a session that only has the resume state (a hook reported the id) hides the external row', async () => {
    const t = await boot();
    t.add(1, path.join(t.base, 'a'), 'Um');
    await indexOn(t, 1);
    const s = await spawn(t, 'Aberta', 'claude');
    sql(t, `UPDATE sessions SET resume_state = '${uuid(1)}' WHERE id = '${s.id}'`);
    expect((await get(t)).items.map((i) => i.ref.id)).toEqual([s.id]);
  });

  it('folder mode never calls the model', async () => {
    const t = await boot();
    await spawn(t, 'Um');
    await propose(t, 'folder');
    expect(asked).toBe(0);
    expect(new Set(Array.from({ length: 50 }, () => groupEmoji('minha loja'))).size).toBe(1);
  });

  it('no brain tool reaches the board (so neither does the voice, which talks to the brain)', () => {
    expect(BRAIN_TOOLS.map((t) => t.name).filter((n) => /board|quadro|organiz|grupo|emoji/i.test(n))).toEqual([]);
  });

  it("an external session's board name is its alias: the other listings answer to it", async () => {
    const t = await boot();
    t.add(1, path.join(t.base, 'a'), 'Um');
    await indexOn(t, 1);
    await apply(t, 'ai');
    const listed = (await t.ctl.request({ type: 'list_external_sessions', provider: 'claude' })) as ExternalSession[];
    expect(listed[0]).toMatchObject({ alias: 'Nome 1', title: 'Um' });
  });

  it("an existing group is reused and stays the user's", async () => {
    const t = await boot();
    const s = await spawn(t, 'Um');
    const mine = await board(t, { type: 'board_group_create', name: 'loja', emoji: '⭐' });
    const b = await apply(t, 'ai');
    expect(b.groups).toEqual([{ ...mine.groups[0] }]);
    expect(item(b, s.id).groupId).toBe(mine.groups[0]!.id);
  });

  it('apply is one transaction: a failure in the middle changes nothing', async () => {
    const t = await boot();
    t.add(1, path.join(t.base, 'a'), 'Um');
    t.add(2, path.join(t.base, 'a'), 'Dois');
    await indexOn(t, 2);
    await spawn(t, 'Tres');
    const before = await get(t);
    const p = await propose(t, 'ai');
    // the oldest external is applied last
    sql(t, `CREATE TRIGGER boom BEFORE INSERT ON external_alias WHEN NEW.external_id = '${uuid(1)}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    await expect(t.ctl.request({ type: 'board_apply', proposalId: p.id })).rejects.toThrow('boom');
    expect(await get(t)).toEqual(before);
  });

  it('undo has one level and restores group, emoji and both kinds of name exactly', async () => {
    const t = await boot();
    t.add(1, path.join(t.base, 'a'), 'Um');
    await indexOn(t, 1);
    const s = await spawn(t, 'Dois');
    const before = await get(t);
    await apply(t, 'ai');
    const b = await board(t, { type: 'board_undo' });
    expect({ ...b, offer: before.offer }).toEqual(before);
    // one level: a second apply replaces the snapshot, one undo goes back to the first apply only
    await apply(t, 'ai');
    await board(t, { type: 'board_items_set', refs: [{ source: 'jarbas', id: s.id }], pinned: true });
    await apply(t, 'folder');
    const once = await board(t, { type: 'board_undo' });
    expect(once.canUndo).toBe(false);
    expect(item(once, s.id).name).toMatch(/^Nome /);
  });

  it('undo keeps each field the user changed after the apply', async () => {
    const t = await boot();
    t.add(1, path.join(t.base, 'a'), 'Um');
    await indexOn(t, 1);
    const s = await spawn(t, 'Dois');
    const applied = await apply(t, 'ai');
    const made = applied.groups[0]!.id;
    const mine = (await board(t, { type: 'board_group_create', name: 'Minha', emoji: '⭐' })).groups.find((g) => g.name === 'Minha')!.id;
    const ext = [{ source: 'claude' as const, id: uuid(1) }];
    const own = [{ source: 'jarbas' as const, id: s.id }];
    // the user sets each one again, in two cases to the very value the organizer had written
    await board(t, { type: 'board_items_set', refs: ext, groupId: made });
    await board(t, { type: 'board_items_set', refs: ext, emoji: '🛒' });
    await board(t, { type: 'board_items_set', refs: ext, name: item(applied, uuid(1)).name });
    await board(t, { type: 'board_items_set', refs: own, groupId: mine });
    await board(t, { type: 'board_items_set', refs: own, emoji: '🧠' });
    await board(t, { type: 'board_items_set', refs: own, name: 'Meu' });
    const b = await board(t, { type: 'board_undo' });
    expect(item(b, uuid(1))).toMatchObject({ groupId: made, emoji: '🛒', name: item(applied, uuid(1)).name });
    expect(item(b, s.id)).toMatchObject({ groupId: mine, emoji: '🧠', name: 'Meu' });
  });

  it('the audit of propose, apply and undo holds counts only', async () => {
    const t = await boot('Segredo');
    await spawn(t, 'Um');
    await apply(t, 'ai');
    await board(t, { type: 'board_undo' });
    for (const action of ['board_propose', 'board_apply', 'board_undo']) {
      for (const detail of t.auditOf(action)) expect(Object.entries(detail).every(([k, v]) => typeof v === 'number' || (k === 'mode' && v === 'ai'))).toBe(true);
    }
    expect(t.auditOf('rename_session')).toEqual([]);
    expect(JSON.stringify(t.d.audit.list(2000))).not.toContain('Segredo');
  });

  it('a name the user typed after the proposal was made is kept by apply', async () => {
    const t = await boot();
    t.add(1, path.join(t.base, 'a'), 'Um');
    await indexOn(t, 1);
    const s = await spawn(t, 'Dois');
    const p = await propose(t, 'ai');
    await t.ctl.request({ type: 'rename_session', sessionId: s.id, title: 'Meu' });
    await t.ctl.request({ type: 'rename_external_session', provider: 'claude', externalId: uuid(1), name: 'Minha' });
    const b = await board(t, { type: 'board_apply', proposalId: p.id });
    expect([item(b, s.id).name, item(b, uuid(1)).name]).toEqual(['Meu', 'Minha']);
  });

  it("an alias typed before the board existed is the user's", async () => {
    const t = await boot();
    t.add(1, path.join(t.base, 'a'), 'Um');
    await indexOn(t, 1);
    sql(t, `INSERT INTO external_alias (provider, external_id, alias, updated_at) VALUES ('claude', '${uuid(1)}', 'Antigo', 1)`);
    expect(item(await apply(t, 'ai'), uuid(1)).name).toBe('Antigo');
  });

  it('a title goes to the model cut to 120 characters', async () => {
    const t = await boot();
    await spawn(t, 'y'.repeat(190));
    await propose(t, 'ai');
    expect((JSON.parse(states[0]!) as { titulo: string }).titulo).toHaveLength(120);
  });

});

describe('the emoji of a session organized by folder', () => {
  it('is what the title suggests, else the emoji of its group', () => {
    expect(itemEmoji('Corrige o login', '🛍️')).toBe('🐛');
    expect(itemEmoji('Rainfall', '🛍️')).toBe('🛍️');
  });
});
