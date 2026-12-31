import type { DatabaseSync } from 'node:sqlite';

export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    preset TEXT NOT NULL,
    project_root TEXT NOT NULL,
    title TEXT NOT NULL,
    role TEXT NOT NULL,
    initial_prompt TEXT,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    resume_state TEXT
  );
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    ts INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE INDEX events_by_session ON events(session_id, seq);
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL
  );
  CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  `
  CREATE TABLE projects (
    root TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // Plan 2B: root becomes the canonical (realpath) key; display_root keeps the path as the user gave it.
  `
  ALTER TABLE projects ADD COLUMN display_root TEXT;
  UPDATE projects SET display_root = root;
  `,
  // Plan 2B: who spawned a session (createdByBrain) is looked up by session id among spawn_session rows.
  `
  CREATE INDEX audit_spawn_session ON audit ((CASE WHEN json_valid(detail) THEN json_extract(detail, '$.sessionId') END))
    WHERE action = 'spawn_session';
  `,
  // Plan 2B: the case-preserved realpath at registration (root is lowercased on Windows); sessions spawn there.
  `
  ALTER TABLE projects ADD COLUMN real_root TEXT;
  `,
  // Plan 3M-1: conversations (history + full-text index), long-term memories (+ index) and memory proposals.
  // Messages are deleted explicitly (no ON DELETE CASCADE), so the FTS delete triggers always run.
  `
  CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT,
    summary TEXT,
    brain_session_id TEXT,
    context_tokens INTEGER
  );
  CREATE INDEX conversations_by_end ON conversations(ended_at);
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL REFERENCES conversations(id),
    ts INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'jarbas')),
    text TEXT NOT NULL,
    task_id TEXT
  );
  CREATE INDEX messages_by_conversation ON messages(conversation_id, id);
  CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
  CREATE TRIGGER messages_fts_au AFTER UPDATE OF text ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL CHECK (category IN ('preferencia', 'pessoa', 'projeto', 'regra', 'fato')),
    text TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ativa', 'substituida')),
    hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    approved_at INTEGER NOT NULL,
    superseded_at INTEGER,
    superseded_by INTEGER,
    source_conversation_id TEXT
  );
  CREATE UNIQUE INDEX memories_active_hash ON memories(hash) WHERE status = 'ativa';
  CREATE INDEX memories_by_superseded_by ON memories(superseded_by);
  CREATE VIRTUAL TABLE memories_fts USING fts5(text, content='memories', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
  CREATE TRIGGER memories_fts_au AFTER UPDATE OF text ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TABLE memory_proposals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL CHECK (status IN ('pendente', 'aprovada', 'recusada', 'expirada')),
    operations TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    resolved_at INTEGER,
    source_conversation_id TEXT
  );
  CREATE INDEX memory_proposals_by_status ON memory_proposals(status, id);
  CREATE INDEX memory_proposals_by_conversation ON memory_proposals(source_conversation_id);
  `,
  // Plan 3M-1 (security review, OWASP ASI06): a conversation that read untrusted content marks the proposals made in it.
  `
  ALTER TABLE conversations ADD COLUMN read_untrusted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE memory_proposals ADD COLUMN untrusted_context INTEGER NOT NULL DEFAULT 0;
  `,
  // Plan 3M-2: tasks (spec 3M §3), their session links (a session belongs to at most one task), dated notes with a
  // full-text index, and the conversation's task in focus (focar_tarefa; a rotation opens a conversation without one).
  // Notes and links are deleted explicitly (no ON DELETE CASCADE), so the FTS delete trigger always runs.
  `
  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    project_root TEXT,
    cwd TEXT,
    branch TEXT,
    status TEXT NOT NULL CHECK (status IN ('a_fazer', 'em_andamento', 'em_espera', 'concluida', 'cancelada')),
    summary TEXT NOT NULL DEFAULT '',
    card TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER,
    done_at INTEGER,
    cancelled_at INTEGER,
    archived_at INTEGER,
    last_activity_at INTEGER NOT NULL
  );
  CREATE INDEX tasks_by_activity ON tasks(last_activity_at);
  CREATE TABLE task_sessions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id),
    task_id INTEGER NOT NULL REFERENCES tasks(id),
    linked_at INTEGER NOT NULL,
    end_noted INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX task_sessions_by_task ON task_sessions(task_id);
  CREATE TABLE task_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL REFERENCES tasks(id),
    ts INTEGER NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('user', 'jarbas', 'sistema')),
    text TEXT NOT NULL
  );
  CREATE INDEX task_notes_by_task ON task_notes(task_id, id);
  CREATE VIRTUAL TABLE task_notes_fts USING fts5(text, content='task_notes', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER task_notes_fts_ai AFTER INSERT ON task_notes BEGIN
    INSERT INTO task_notes_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER task_notes_fts_ad AFTER DELETE ON task_notes BEGIN
    INSERT INTO task_notes_fts(task_notes_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
  CREATE TRIGGER task_notes_fts_au AFTER UPDATE OF text ON task_notes BEGIN
    INSERT INTO task_notes_fts(task_notes_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO task_notes_fts(rowid, text) VALUES (new.id, new.text);
  END;
  ALTER TABLE conversations ADD COLUMN focus_task_id INTEGER;
  CREATE INDEX messages_by_task ON messages(task_id) WHERE task_id IS NOT NULL;
  `,
  // v9 (3M-2 security review): the brain wrote into the task during a tainted turn (additive; never cleared)
  `
  ALTER TABLE tasks ADD COLUMN tainted_write INTEGER NOT NULL DEFAULT 0;
  `,
  // v10 (3S-2 follow-up): where a session came from in another tool (ExternalOrigin JSON: provider, id = the resume
  // key, title, the claude.ai link); kept apart from resume_state, which the adapter rewrites as the agent reports ids
  `
  ALTER TABLE sessions ADD COLUMN external_origin TEXT;
  `,
  // v11 (Item 0): persistent index of the other tools' sessions (no message content), negative verdicts per file and the
  // user's own aliases (never written to the tools' folders)
  `
  CREATE TABLE external_index (
    provider TEXT NOT NULL CHECK (provider IN ('claude','codex','opencode')),
    external_id TEXT NOT NULL,
    title TEXT NOT NULL,
    cwd TEXT,
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    bytes INTEGER NOT NULL DEFAULT 0,
    file_rel TEXT NOT NULL,
    file_mtime INTEGER NOT NULL,
    file_size INTEGER NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (provider, external_id)
  );
  CREATE INDEX external_index_by_updated ON external_index(updated_at);
  CREATE INDEX external_index_by_cwd ON external_index(cwd);
  CREATE UNIQUE INDEX external_index_by_file ON external_index(provider, file_rel);
  CREATE TABLE external_skips (
    provider TEXT NOT NULL,
    file_rel TEXT NOT NULL,
    file_mtime INTEGER NOT NULL,
    file_size INTEGER NOT NULL,
    PRIMARY KEY (provider, file_rel)
  );
  CREATE TABLE external_alias (
    provider TEXT NOT NULL,
    external_id TEXT NOT NULL,
    alias TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (provider, external_id)
  );
  `,
  // v12: how often each kind of command was approved by click (permission cards). HMAC fingerprints only: the command
  // and the project path are never stored here.
  `
  CREATE TABLE permission_counts (
    project_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    count INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    PRIMARY KEY (project_key, fingerprint)
  );
  `,
  // v13 (Front 3): the vault search index (derived: rebuilt by scanning the notes, never the source of truth), the
  // reflections (one row per source_key; "day" is the local day, for the daily limits), the skill proposals the future
  // skills front reads, and what the automatic memory needs (who resolved a proposal, where a memory came from).
  `
  CREATE TABLE vault_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    mtime INTEGER NOT NULL,
    size INTEGER NOT NULL,
    tainted INTEGER NOT NULL DEFAULT 0,
    area TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX vault_notes_by_area ON vault_notes(area, mtime);
  CREATE VIRTUAL TABLE vault_notes_fts USING fts5(title, body, content='vault_notes', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER vault_notes_fts_ai AFTER INSERT ON vault_notes BEGIN
    INSERT INTO vault_notes_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
  END;
  CREATE TRIGGER vault_notes_fts_ad AFTER DELETE ON vault_notes BEGIN
    INSERT INTO vault_notes_fts(vault_notes_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
  END;
  CREATE TRIGGER vault_notes_fts_au AFTER UPDATE OF title, body ON vault_notes BEGIN
    INSERT INTO vault_notes_fts(vault_notes_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
    INSERT INTO vault_notes_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
  END;
  CREATE TABLE reflections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('tarefa_concluida', 'sessao_encerrada', 'rotina_rodada', 'manual')),
    status TEXT NOT NULL CHECK (status IN ('pendente', 'ok', 'ignorada', 'invalida', 'falhou', 'adiada_por_limite', 'indisponivel')),
    code TEXT,
    title TEXT,
    summary TEXT,
    note_path TEXT,
    plan TEXT,
    made_memories INTEGER NOT NULL DEFAULT 0,
    made_plan INTEGER NOT NULL DEFAULT 0,
    made_skill INTEGER NOT NULL DEFAULT 0,
    only_user_input INTEGER NOT NULL DEFAULT 0,
    in_chars INTEGER NOT NULL DEFAULT 0,
    out_chars INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    day TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX reflections_by_day ON reflections(day, status);
  CREATE TABLE skill_proposals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL CHECK (status IN ('pendente', 'aprovada', 'recusada', 'expirada')),
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    body TEXT NOT NULL,
    reason TEXT NOT NULL,
    reflection_id INTEGER,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX skill_proposals_by_status ON skill_proposals(status, id);
  ALTER TABLE memory_proposals ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE memory_proposals ADD COLUMN origin TEXT NOT NULL DEFAULT 'brain';
  ALTER TABLE memory_proposals ADD COLUMN undone_at INTEGER;
  ALTER TABLE memories ADD COLUMN proposal_id INTEGER;
  ALTER TABLE memories ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;
  `,
  // Front 4 (skills): the installed skills (metadata only: the files live in <dataDir>/skillbase), the versions kept for
  // reverting, the sources the user allows, and three columns on the proposals (improvement of an installed skill, the
  // hash it was written against, when it was approved). A skill's text is never stored here beyond its description.
  `
  CREATE TABLE skills (
    name TEXT PRIMARY KEY,
    origin TEXT NOT NULL CHECK (origin IN ('propria', 'proposta', 'github', 'hermes', 'restaurada')),
    kind_source TEXT CHECK (kind_source IS NULL OR kind_source IN ('github', 'hermes')),
    source_id INTEGER,
    source_ref_sha TEXT,
    source_label TEXT,
    description TEXT NOT NULL,
    version_sha TEXT NOT NULL,
    content_sha TEXT NOT NULL,
    installed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    available INTEGER NOT NULL DEFAULT 1,
    automatic INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'alterada_fora'))
  );
  CREATE TABLE skill_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    version_sha TEXT NOT NULL,
    content_sha TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX skill_versions_by_name ON skill_versions(name, id);
  CREATE TABLE skill_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('github', 'hermes')),
    owner TEXT,
    repo TEXT,
    ref TEXT,
    added_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX skill_sources_unique ON skill_sources(kind, COALESCE(owner, ''), COALESCE(repo, ''), COALESCE(ref, ''));
  ALTER TABLE skill_proposals ADD COLUMN kind TEXT NOT NULL DEFAULT 'nova' CHECK (kind IN ('nova', 'melhoria'));
  ALTER TABLE skill_proposals ADD COLUMN base_sha TEXT;
  ALTER TABLE skill_proposals ADD COLUMN approved_at INTEGER;
  `,
  // Automatic memory without a click: what the grounding check did not let in is kept as a short read-only history
  // ("Descartadas pelo Jarbas"), restorable by the user with one click.
  `
  CREATE TABLE memory_discards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    origin TEXT NOT NULL,
    code TEXT NOT NULL,
    operations TEXT NOT NULL,
    restored_at INTEGER
  );
  `,
  // Lote G: skills shipped with the app (origin 'embutida'). SQLite cannot change a CHECK: the table is rebuilt.
  `
  CREATE TABLE skills_new (
    name TEXT PRIMARY KEY,
    origin TEXT NOT NULL CHECK (origin IN ('propria', 'proposta', 'github', 'hermes', 'restaurada', 'embutida')),
    kind_source TEXT CHECK (kind_source IS NULL OR kind_source IN ('github', 'hermes')),
    source_id INTEGER,
    source_ref_sha TEXT,
    source_label TEXT,
    description TEXT NOT NULL,
    version_sha TEXT NOT NULL,
    content_sha TEXT NOT NULL,
    installed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    available INTEGER NOT NULL DEFAULT 1,
    automatic INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'alterada_fora'))
  );
  INSERT INTO skills_new SELECT name, origin, kind_source, source_id, source_ref_sha, source_label, description, version_sha, content_sha, installed_at, updated_at, available, automatic, state FROM skills;
  DROP TABLE skills;
  ALTER TABLE skills_new RENAME TO skills;
  `,
  // v17 (Fase 4, ramo isolado): the git worktree a session runs in (SessionWorktree JSON: path, branch); NULL = the project folder.
  // Cleared once the user removes the worktree.
  `
  ALTER TABLE sessions ADD COLUMN worktree TEXT;
  `,
  // v18 (session board): groups, what the board adds to each session (never its content), the offer and the undo snapshot.
  // Sessions the user had already renamed keep their name from the organizer.
  `
  CREATE TABLE board_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    emoji TEXT NOT NULL,
    position INTEGER NOT NULL,
    collapsed INTEGER NOT NULL DEFAULT 0,
    set_by TEXT NOT NULL CHECK (set_by IN ('user','organizer'))
  );
  CREATE TABLE board_items (
    source TEXT NOT NULL CHECK (source IN ('jarbas','claude','codex','opencode')),
    ref_id TEXT NOT NULL,
    group_id TEXT,
    group_by TEXT CHECK (group_by IN ('user','organizer')),
    emoji TEXT,
    emoji_by TEXT CHECK (emoji_by IN ('user','organizer')),
    name_by TEXT CHECK (name_by IN ('user','organizer')),
    original_title TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (source, ref_id)
  );
  CREATE TABLE board_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT OR IGNORE INTO board_items (source, ref_id, name_by)
    SELECT 'jarbas', json_extract(detail, '$.sessionId'), 'user' FROM audit
    WHERE action = 'rename_session' AND json_valid(detail) AND json_extract(detail, '$.sessionId') IS NOT NULL;
  `,
];

export class NewerSchemaError extends Error {
  constructor(found: number, supported: number) {
    super(`database schema version ${found} was created by a newer version of Jarbas (this version supports up to ${supported}); refusing to open it`);
    this.name = 'NewerSchemaError';
  }
}

/** Rolls back if a transaction is still open, never letting a ROLLBACK failure replace the original error. */
export function safeRollback(db: DatabaseSync): void {
  if (!db.isTransaction) return;
  try {
    db.exec('ROLLBACK');
  } catch {
    // the original error is what matters
  }
}

export function migrate(db: DatabaseSync, migrations: readonly string[] = MIGRATIONS): void {
  const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (current > migrations.length) throw new NewerSchemaError(current, migrations.length);
  for (let i = current; i < migrations.length; i++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migrations[i]!);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      safeRollback(db);
      throw err;
    }
  }
}
