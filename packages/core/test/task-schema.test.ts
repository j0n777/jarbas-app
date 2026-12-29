import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FTS_TABLES, Store } from '../src/index';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-task-schema-'));
  tmpDirs.push(dir);
  return path.join(dir, 'jarbas.db');
}

const insertTask = (s: Store, title = 't') =>
  (s.db
    .prepare("INSERT INTO tasks (title, status, created_at, updated_at, last_activity_at) VALUES (?, 'a_fazer', 1, 1, 1) RETURNING id")
    .get(title) as { id: number }).id;
const insertSession = (s: Store, id: string) =>
  s.db
    .prepare(
      "INSERT INTO sessions (id, node_id, kind, preset, project_root, title, role, status, created_at, updated_at) VALUES (?, 'local', 'pty', 'shell', '/p', 't', 'worker', 'running', 1, 1)",
    )
    .run(id);

describe('migration 8 — tasks', () => {
  it('creates the task tables, the notes index and the conversation focus column', () => {
    const s = Store.open(':memory:');
    const names = (s.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all() as { name: string }[]).map((r) => r.name);
    for (const n of ['tasks', 'task_sessions', 'task_notes', 'task_notes_fts', 'messages_by_task', 'task_sessions_by_task']) expect(names, n).toContain(n);
    const cols = (s.db.prepare('PRAGMA table_info(conversations)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('focus_task_id');
    expect(FTS_TABLES).toEqual(['messages_fts', 'memories_fts', 'task_notes_fts', 'vault_notes_fts']);
    s.close();
  });

  it('only the five statuses and the three note authors are storable', () => {
    const s = Store.open(':memory:');
    expect(() => s.db.prepare("INSERT INTO tasks (title, status, created_at, updated_at, last_activity_at) VALUES ('x', 'arquivada', 1, 1, 1)").run()).toThrow();
    const id = insertTask(s);
    expect(() => s.db.prepare("INSERT INTO task_notes (task_id, ts, author, text) VALUES (?, 1, 'robo', 'x')").run(id)).toThrow();
    s.close();
  });

  it('a session belongs to at most one task, and only a known session can be linked', () => {
    const s = Store.open(':memory:');
    const a = insertTask(s, 'a');
    const b = insertTask(s, 'b');
    insertSession(s, 's1');
    s.db.prepare('INSERT INTO task_sessions (session_id, task_id, linked_at) VALUES (?, ?, 1)').run('s1', a);
    expect(() => s.db.prepare('INSERT INTO task_sessions (session_id, task_id, linked_at) VALUES (?, ?, 1)').run('s1', b)).toThrow();
    expect(() => s.db.prepare('INSERT INTO task_sessions (session_id, task_id, linked_at) VALUES (?, ?, 1)').run('nope', b)).toThrow();
    s.close();
  });

  it('notes are searchable without accents, and the index follows deletions', () => {
    const s = Store.open(':memory:');
    const id = insertTask(s);
    s.db.prepare("INSERT INTO task_notes (task_id, ts, author, text) VALUES (?, 1, 'jarbas', 'Migração do avião concluída')").run(id);
    const hits = () => s.db.prepare("SELECT rowid FROM task_notes_fts WHERE task_notes_fts MATCH '\"aviao\"'").all();
    expect(hits()).toHaveLength(1);
    s.db.prepare('DELETE FROM task_notes WHERE task_id = ?').run(id);
    expect(hits()).toHaveLength(0);
    s.close();
  });

  it('editing a note refreshes the search (task_notes_fts_au): the new words are found, the old ones are not', () => {
    const s = Store.open(':memory:');
    const id = insertTask(s);
    s.db.prepare("INSERT INTO task_notes (task_id, ts, author, text) VALUES (?, 1, 'jarbas', 'texto antigo')").run(id);
    const hits = (word: string) => s.db.prepare('SELECT rowid FROM task_notes_fts WHERE task_notes_fts MATCH ?').all(`"${word}"`);
    expect(hits('antigo')).toHaveLength(1);
    s.db.prepare("UPDATE task_notes SET text = 'conteúdo novo' WHERE task_id = ?").run(id);
    expect(hits('antigo')).toHaveLength(0);
    expect(hits('novo')).toHaveLength(1);
    s.close();
  });

  it('an out-of-sync notes index is rebuilt at open (the database is not quarantined)', () => {
    const file = tmpFile();
    const s1 = Store.open(file);
    const id = insertTask(s1);
    const n = s1.db.prepare("INSERT INTO task_notes (task_id, ts, author, text) VALUES (?, 1, 'user', 'nota perdida') RETURNING id").get(id) as { id: number };
    s1.db.prepare("INSERT INTO task_notes_fts(task_notes_fts, rowid, text) VALUES ('delete', ?, 'nota perdida')").run(n.id);
    s1.close();
    const rebuilt: string[][] = [];
    let corrupt = false;
    const s2 = Store.open(file, { onFtsRebuilt: (t) => rebuilt.push(t), onCorrupt: () => void (corrupt = true) });
    expect(corrupt).toBe(false);
    expect(rebuilt).toEqual([['task_notes_fts']]);
    expect(s2.db.prepare("SELECT rowid FROM task_notes_fts WHERE task_notes_fts MATCH '\"perdida\"'").all()).toHaveLength(1);
    s2.close();
  });
});
