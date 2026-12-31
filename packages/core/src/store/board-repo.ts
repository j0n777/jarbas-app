import type { Store } from './store';

export type BoardSetBy = 'user' | 'organizer';

export interface BoardGroupRow {
  id: string;
  name: string;
  emoji: string;
  position: number;
  collapsed: boolean;
  setBy: BoardSetBy;
}

/** What the board knows about one session beyond what the session itself holds. `…By`: who set the field; absent: nobody. */
export interface BoardItemRow {
  source: string;
  id: string;
  groupId?: string;
  groupBy?: BoardSetBy;
  emoji?: string;
  emojiBy?: BoardSetBy;
  nameBy?: BoardSetBy;
  /** The title a Jarbas session had before the organizer renamed it. */
  originalTitle?: string;
  pinned: boolean;
  hidden: boolean;
}

interface DbItem {
  source: string;
  ref_id: string;
  group_id: string | null;
  group_by: BoardSetBy | null;
  emoji: string | null;
  emoji_by: BoardSetBy | null;
  name_by: BoardSetBy | null;
  original_title: string | null;
  pinned: number;
  hidden: number;
}

const toItem = (r: DbItem): BoardItemRow => ({
  source: r.source,
  id: r.ref_id,
  ...(r.group_id !== null ? { groupId: r.group_id } : {}),
  ...(r.group_by !== null ? { groupBy: r.group_by } : {}),
  ...(r.emoji !== null ? { emoji: r.emoji } : {}),
  ...(r.emoji_by !== null ? { emojiBy: r.emoji_by } : {}),
  ...(r.name_by !== null ? { nameBy: r.name_by } : {}),
  ...(r.original_title !== null ? { originalTitle: r.original_title } : {}),
  pinned: r.pinned === 1,
  hidden: r.hidden === 1,
});

/** The session board's tables: groups, per-session rows and a small key/value (the offer and the undo snapshot). */
export class BoardRepo {
  constructor(private readonly store: Store) {}

  groups(): BoardGroupRow[] {
    const rows = this.store.db.prepare('SELECT id, name, emoji, position, collapsed, set_by FROM board_groups ORDER BY position, id').all() as unknown as {
      id: string; name: string; emoji: string; position: number; collapsed: number; set_by: BoardSetBy;
    }[];
    return rows.map((r) => ({ id: r.id, name: r.name, emoji: r.emoji, position: r.position, collapsed: r.collapsed === 1, setBy: r.set_by }));
  }

  saveGroup(g: BoardGroupRow): void {
    this.store.db
      .prepare(
        `INSERT INTO board_groups (id, name, emoji, position, collapsed, set_by) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, emoji = excluded.emoji, position = excluded.position, collapsed = excluded.collapsed, set_by = excluded.set_by`,
      )
      .run(g.id, g.name, g.emoji, g.position, g.collapsed ? 1 : 0, g.setBy);
  }

  /** The group's sessions go back to "no group"; no session row is deleted. */
  deleteGroup(id: string): void {
    this.store.db.prepare('UPDATE board_items SET group_id = NULL, group_by = NULL WHERE group_id = ?').run(id);
    this.store.db.prepare('DELETE FROM board_groups WHERE id = ?').run(id);
  }

  groupInUse(id: string): boolean {
    return this.store.db.prepare('SELECT 1 FROM board_items WHERE group_id = ? LIMIT 1').get(id) !== undefined;
  }

  items(): BoardItemRow[] {
    return (this.store.db.prepare('SELECT * FROM board_items').all() as unknown as DbItem[]).map(toItem);
  }

  item(source: string, id: string): BoardItemRow {
    const r = this.store.db.prepare('SELECT * FROM board_items WHERE source = ? AND ref_id = ?').get(source, id) as unknown as DbItem | undefined;
    return r ? toItem(r) : { source, id, pinned: false, hidden: false };
  }

  saveItem(i: BoardItemRow): void {
    this.store.db
      .prepare(
        `INSERT INTO board_items (source, ref_id, group_id, group_by, emoji, emoji_by, name_by, original_title, pinned, hidden)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source, ref_id) DO UPDATE SET group_id = excluded.group_id, group_by = excluded.group_by, emoji = excluded.emoji,
           emoji_by = excluded.emoji_by, name_by = excluded.name_by, original_title = excluded.original_title, pinned = excluded.pinned, hidden = excluded.hidden`,
      )
      .run(i.source, i.id, i.groupId ?? null, i.groupBy ?? null, i.emoji ?? null, i.emojiBy ?? null, i.nameBy ?? null, i.originalTitle ?? null, i.pinned ? 1 : 0, i.hidden ? 1 : 0);
  }

  /** Every row of a session of another tool (the index was turned off). */
  deleteExternalItems(): void {
    this.store.db.exec("DELETE FROM board_items WHERE source <> 'jarbas'");
  }

  meta(key: string): string | undefined {
    const r = this.store.db.prepare('SELECT value FROM board_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value;
  }

  setMeta(key: string, value: string | undefined): void {
    if (value === undefined) this.store.db.prepare('DELETE FROM board_meta WHERE key = ?').run(key);
    else this.store.db.prepare('INSERT INTO board_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
}
