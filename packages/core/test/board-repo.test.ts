import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { BoardRepo, migrate, MIGRATIONS, Store } from '../src';

describe('session board tables', () => {
  it('the migration keeps the names the user had already given to sessions', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, MIGRATIONS.slice(0, -1));
    db.exec(`INSERT INTO audit (ts, actor, action, detail) VALUES (1, 'user', 'rename_session', '{"sessionId":"s1","chars":3}'), (2, 'user', 'spawn_session', '{"sessionId":"s2"}')`);
    migrate(db);
    expect(db.prepare('SELECT source, ref_id, name_by FROM board_items').all()).toEqual([{ source: 'jarbas', ref_id: 's1', name_by: 'user' }]);
  });
  it('deleting a group only ungroups its sessions; external rows can all be forgotten', () => {
    const repo = new BoardRepo(Store.open(':memory:'));
    repo.saveGroup({ id: 'g', name: 'G', emoji: '📁', position: 0, collapsed: false, setBy: 'user' });
    repo.saveItem({ source: 'jarbas', id: 's', groupId: 'g', groupBy: 'user', pinned: true, hidden: false });
    repo.saveItem({ source: 'codex', id: 'x', pinned: false, hidden: true });
    repo.deleteGroup('g');
    expect(repo.item('jarbas', 's')).toEqual({ source: 'jarbas', id: 's', pinned: true, hidden: false });
    repo.deleteExternalItems();
    expect(repo.items().map((i) => i.id)).toEqual(['s']);
  });
});
