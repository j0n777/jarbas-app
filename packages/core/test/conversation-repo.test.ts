import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MESSAGE_TEXT_MAX, SUMMARY_MAX } from '@jarbas/protocol';
import { cleanMessageText, cleanSummary, ConversationRepo, Store } from '../src/index';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-conv-'));
  tmpDirs.push(dir);
  return path.join(dir, 'jarbas.db');
}

function repo(start = 1000) {
  let t = start;
  let n = 0;
  const clock = { now: () => t, advance: (ms: number) => void (t += ms) };
  const store = Store.open(':memory:');
  const r = new ConversationRepo(store, { now: clock.now, newId: () => `c${++n}` });
  return { r, clock, store };
}

describe('ConversationRepo — storage', () => {
  it('opens one conversation at a time and records messages redacted, without control characters, bounded', () => {
    const { r } = repo();
    const c = r.ensureOpen();
    expect(r.ensureOpen().id).toBe(c.id);
    const secret = `sk-ant-api03-${'x'.repeat(40)}`;
    const m = r.addMessage(c.id, 'user', `minha chave é ${secret}\u001b[31m vermelho`);
    expect(m.text).toBe('minha chave é [REDACTED] vermelho');
    expect(m).toMatchObject({ conversationId: c.id, role: 'user', ts: 1000 });
    expect(r.addMessage(c.id, 'jarbas', 'y'.repeat(25_000)).text).toHaveLength(20_000);
    expect(r.messageCount(c.id)).toBe(2);
  });

  it('closes once with a cleaned summary; the next ensureOpen opens a new conversation', () => {
    const { r, clock } = repo();
    const c = r.ensureOpen();
    r.addMessage(c.id, 'user', 'oi');
    clock.advance(10);
    const closed = r.close(c.id, 'manual', `Objetivo: x token=abcdefgh ${'z'.repeat(3000)}`)!;
    expect(closed).toMatchObject({ id: c.id, endedAt: 1010, endReason: 'manual' });
    expect(closed.summary!.length).toBe(2500);
    expect(closed.summary).toContain('token=[REDACTED]');
    expect(r.close(c.id, 'daily', 'outro')).toEqual(closed); // already closed: unchanged
    expect(r.current()).toBeUndefined();
    expect(r.lastClosed()?.id).toBe(c.id);
    const next = r.ensureOpen();
    expect(next.id).not.toBe(c.id);
    expect(r.close(next.id, 'manual', '   ')!.summary).toBeNull();
  });

  it('keeps the provider conversation id on the open conversation only', () => {
    const { r } = repo();
    expect(r.brainSession()).toBeUndefined();
    expect(r.setBrainSession('s-1')).toBe(false); // nothing open
    const c = r.ensureOpen();
    expect(r.setBrainSession('s-1')).toBe(true);
    expect(r.brainSession()).toBe('s-1');
    r.clearBrainSession();
    expect(r.brainSession()).toBeUndefined();
    r.setBrainSession('s-2');
    r.close(c.id, 'manual');
    expect(r.brainSession()).toBeUndefined(); // a closed conversation is never resumed
  });

  it('adopts a legacy kv session id into an open conversation (an id already set wins)', () => {
    const { r } = repo();
    r.adoptBrainSession('legacy');
    expect(r.brainSession()).toBe('legacy');
    r.adoptBrainSession('other');
    expect(r.brainSession()).toBe('legacy');
  });

  it('stores the context size per conversation', () => {
    const { r } = repo();
    const c = r.ensureOpen();
    expect(r.contextTokens(c.id)).toBeUndefined();
    r.setContextTokens(c.id, 123_456);
    expect(r.contextTokens(c.id)).toBe(123_456);
  });

  it('remembers that a conversation read untrusted content (ASI06 provenance), per conversation and persisted', () => {
    const file = tmpFile();
    const store = Store.open(file);
    const r = new ConversationRepo(store, { now: () => 1000, newId: () => 'c1' });
    const c = r.ensureOpen();
    expect(r.readUntrusted(c.id)).toBe(false);
    r.markUntrustedRead(c.id);
    r.markUntrustedRead(c.id);
    expect(r.readUntrusted(c.id)).toBe(true);
    expect(r.readUntrusted('nope')).toBe(false);
    store.close();
    const reopened = Store.open(file);
    expect(new ConversationRepo(reopened, { now: () => 2000 }).readUntrusted('c1')).toBe(true);
    reopened.close();
  });

  it('lastMessages returns the newest n (oldest first), optionally before an id', () => {
    const { r } = repo();
    const c = r.ensureOpen();
    const ids = Array.from({ length: 12 }, (_, i) => r.addMessage(c.id, i % 2 ? 'jarbas' : 'user', `m${i}`).id);
    expect(r.lastMessages(c.id, 10).map((m) => m.text)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11']);
    expect(r.lastMessages(c.id, 3, { beforeId: ids[11] }).map((m) => m.text)).toEqual(['m8', 'm9', 'm10']);
  });
});

describe('ConversationRepo — pages', () => {
  it('pages by id: newest page first, oldest first inside, with the conversations and the open one', () => {
    const { r } = repo();
    const a = r.ensureOpen();
    for (let i = 0; i < 70; i++) r.addMessage(a.id, 'user', `a${i}`);
    r.close(a.id, 'daily', 'resumo A');
    const b = r.ensureOpen();
    for (let i = 0; i < 50; i++) r.addMessage(b.id, 'jarbas', `b${i}`);
    const p1 = r.page({ limit: 50 });
    expect(p1.messages).toHaveLength(50);
    expect(p1.messages[0]!.text).toBe('b0');
    expect(p1.hasMore).toBe(true);
    expect(p1.current?.id).toBe(b.id);
    expect(p1.conversations.map((c) => c.id)).toEqual([b.id]);
    const p2 = r.page({ before: p1.messages[0]!.id, limit: 50 });
    expect(p2.messages.map((m) => m.text)).toEqual(Array.from({ length: 50 }, (_, i) => `a${i + 20}`));
    expect(p2.conversations).toEqual([expect.objectContaining({ id: a.id, summary: 'resumo A', endReason: 'daily' })]);
    const p3 = r.page({ before: p2.messages[0]!.id, limit: 50 });
    expect(p3.messages).toHaveLength(20);
    expect(p3.hasMore).toBe(false);
    expect(r.page({ limit: 500 }).messages).toHaveLength(100); // clamped to 100
  });
});

describe('ConversationRepo — search', () => {
  const T0 = Date.UTC(2026, 9, 1);
  function seeded() {
    const { r, clock } = repo(T0);
    const c = r.ensureOpen();
    r.addMessage(c.id, 'user', 'vamos falar do avião azul');
    clock.advance(1000);
    r.addMessage(c.id, 'jarbas', 'o AVIAO está pronto');
    clock.advance(1000);
    r.addMessage(c.id, 'user', 'nada a ver 😀');
    return r;
  }

  it('ignores accents and case', () => {
    const r = seeded();
    expect(r.search({ query: 'aviao', limit: 10 }).map((h) => h.message.text).sort()).toEqual(['o AVIAO está pronto', 'vamos falar do avião azul']);
  });

  it('treats FTS syntax, quotes and emoji as literal text and never throws', () => {
    const r = seeded();
    for (const q of ['"', '*', 'NEAR(', '-azul', 'avião OR x', 'text:avião', '""""', '😀', '(', 'AND', '^avião']) {
      expect(() => r.search({ query: q, limit: 5 }), q).not.toThrow();
    }
    expect(r.search({ query: 'avião OR x', limit: 5 })).toHaveLength(0); // "OR" is a word to find, not an operator
    expect(r.search({ query: '-azul', limit: 5 }).map((h) => h.message.text)).toEqual(['vamos falar do avião azul']);
    expect(r.search({ query: '   ', limit: 5 })).toEqual([]);
  });

  it('filters by date (until is exclusive) and limits the hits', () => {
    const r = seeded();
    expect(r.search({ query: 'aviao', limit: 10, since: T0 + 500 }).map((h) => h.message.text)).toEqual(['o AVIAO está pronto']);
    expect(r.search({ query: 'aviao', limit: 10, until: T0 + 500 }).map((h) => h.message.text)).toEqual(['vamos falar do avião azul']);
    expect(r.search({ query: 'aviao', limit: 1 })).toHaveLength(1);
  });

  it('returns each hit with up to `around` neighbours of the same conversation', () => {
    const { r } = repo();
    const a = r.ensureOpen();
    for (const t of ['a1', 'a2', 'a3 alvo', 'a4', 'a5', 'a6']) r.addMessage(a.id, 'user', t);
    r.close(a.id, 'manual');
    const b = r.ensureOpen();
    r.addMessage(b.id, 'user', 'b1');
    const [hit] = r.searchWithContext({ query: 'alvo', limit: 3, around: 2 });
    expect(hit!.context.map((m) => m.text)).toEqual(['a1', 'a2', 'a3 alvo', 'a4', 'a5']);
    expect(hit!.hit.text).toBe('a3 alvo');
    expect(hit!.conversation.id).toBe(a.id);
  });
});

describe('ConversationRepo — deletion', () => {
  it('deletes a conversation for real (messages and index); unknown ids answer undefined', () => {
    const { r } = repo();
    const a = r.ensureOpen();
    r.addMessage(a.id, 'user', 'segredo antigo');
    r.addMessage(a.id, 'jarbas', 'ok');
    r.close(a.id, 'manual');
    const b = r.ensureOpen();
    r.addMessage(b.id, 'user', 'outra');
    expect(r.deleteConversation(a.id)).toEqual({ messages: 2 });
    expect(r.get(a.id)).toBeUndefined();
    expect(r.search({ query: 'segredo', limit: 5 })).toEqual([]);
    expect(r.deleteConversation('nope')).toBeUndefined();
    expect(r.deleteAll()).toEqual({ conversations: 1, messages: 1 });
    expect(r.page({ limit: 50 })).toEqual({ messages: [], conversations: [], current: null, hasMore: false });
  });
});

describe('ConversationRepo — nothing is left behind', () => {
  it('secure_delete is on, in memory and on disk', () => {
    for (const file of [':memory:', tmpFile()]) {
      const s = Store.open(file);
      expect(s.db.prepare('PRAGMA secure_delete').get(), file).toEqual({ secure_delete: 1 });
      s.close();
    }
  });

  it('deleting all the history also empties the search, down to the index itself', () => {
    const { r, store } = repo();
    const a = r.ensureOpen();
    r.addMessage(a.id, 'user', 'segredo antigo');
    r.close(a.id, 'manual');
    r.addMessage(r.ensureOpen().id, 'jarbas', 'outro segredo');
    // the raw index, not the joined search: a stale entry must not hide behind the missing message
    const indexed = () => store.db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH '\"segredo\"'").all();
    expect(indexed()).toHaveLength(2);
    expect(r.search({ query: 'segredo', limit: 5 })).toHaveLength(2);
    r.deleteAll();
    expect(r.search({ query: 'segredo', limit: 5 })).toEqual([]);
    expect(indexed()).toEqual([]);
  });
});

describe('Store — full-text index health', () => {
  it('rebuilds an out-of-sync index at open instead of quarantining the database', () => {
    const file = tmpFile();
    const s1 = Store.open(file);
    const r1 = new ConversationRepo(s1);
    const c = r1.ensureOpen();
    const m = r1.addMessage(c.id, 'user', 'avião perdido');
    // desync: remove the index entry behind the triggers' back
    s1.db.prepare("INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', ?, ?)").run(m.id, m.text);
    s1.close();
    const rebuilt: string[][] = [];
    let corrupt = false;
    const s2 = Store.open(file, { onFtsRebuilt: (t) => rebuilt.push(t), onCorrupt: () => void (corrupt = true) });
    expect(corrupt).toBe(false);
    expect(rebuilt).toEqual([['messages_fts']]);
    expect(new ConversationRepo(s2).search({ query: 'aviao', limit: 5 })).toHaveLength(1);
    s2.close();
  });
});

describe('ConversationRepo — task focus (focar_tarefa)', () => {
  const task = (store: Store) =>
    (store.db
      .prepare("INSERT INTO tasks (title, status, created_at, updated_at, last_activity_at) VALUES ('t', 'em_andamento', 1, 1, 1) RETURNING id")
      .get() as { id: number }).id;

  it('records the messages of a focused conversation with its task and moves the task activity', () => {
    let t = 1000;
    const store = Store.open(':memory:');
    const r = new ConversationRepo(store, { now: () => t, newId: () => 'c1' });
    const id = task(store);
    const c = r.ensureOpen();
    const before = r.addMessage(c.id, 'user', 'antes');
    expect(r.messageTask(before.id)).toBeUndefined();
    r.setFocus(c.id, id);
    expect(r.focus(c.id)).toBe(id);
    t = 5000;
    const during = r.addMessage(c.id, 'jarbas', 'durante');
    expect(r.messageTask(during.id)).toBe(id);
    expect((store.db.prepare('SELECT last_activity_at AS a FROM tasks WHERE id = ?').get(id) as { a: number }).a).toBe(5000);
    r.setFocus(c.id, null);
    expect(r.focus(c.id)).toBeUndefined();
    expect(r.messageTask(r.addMessage(c.id, 'user', 'depois').id)).toBeUndefined();
  });

  it('search filters by the task a message was recorded with ("o que falamos sobre a tarefa X")', () => {
    const store = Store.open(':memory:');
    const r = new ConversationRepo(store);
    const a = task(store);
    const b = task(store);
    const c = r.ensureOpen();
    r.addMessage(c.id, 'user', 'login fora do foco');
    r.setFocus(c.id, a);
    r.addMessage(c.id, 'user', 'login da tarefa a');
    r.setFocus(c.id, b);
    r.addMessage(c.id, 'jarbas', 'login da tarefa b');
    const texts = (taskId?: number) =>
      r.searchWithContext({ query: 'login', limit: 10, around: 0, ...(taskId !== undefined ? { taskId } : {}) }).map((h) => h.hit.text).sort();
    expect(texts()).toEqual(['login da tarefa a', 'login da tarefa b', 'login fora do foco']);
    expect(texts(a)).toEqual(['login da tarefa a']);
    expect(texts(b)).toEqual(['login da tarefa b']);
    expect(texts(999)).toEqual([]);
  });

  it('without a query, lists the task\'s conversations: the latest message of each, newest first, within the bounds', () => {
    let t = 0;
    let n = 0;
    const store = Store.open(':memory:');
    const r = new ConversationRepo(store, { now: () => (t += 10), newId: () => `c${++n}` });
    const a = task(store);
    const b = task(store);
    const say = (text: string, focus: number) => {
      const c = r.ensureOpen();
      r.setFocus(c.id, focus);
      r.addMessage(c.id, 'user', text);
    };
    say('a1', a);
    say('a2', a);
    r.close('c1', 'manual');
    say('b1', b);
    r.close('c2', 'manual');
    say('a3', a);
    const list = (q: { limit: number; until?: number }) => r.searchWithContext({ taskId: a, around: 0, ...q }).map((h) => h.hit.text);
    expect(list({ limit: 10 })).toEqual(['a3', 'a2']);
    expect(list({ limit: 1 })).toEqual(['a3']);
    const a3 = r.searchWithContext({ taskId: a, around: 0, limit: 1 })[0]!.hit.ts;
    expect(list({ limit: 10, until: a3 })).toEqual(['a2']);
    expect(r.search({ limit: 10 })).toEqual([]); // neither a query nor a task: never "everything"
  });

  it('a rotation ends the focus: the next conversation starts without one', () => {
    let n = 0;
    const store = Store.open(':memory:');
    const r = new ConversationRepo(store, { newId: () => `c${++n}` });
    const id = task(store);
    const c1 = r.ensureOpen();
    r.setFocus(c1.id, id);
    r.addMessage(c1.id, 'user', 'x');
    r.close(c1.id, 'manual');
    const c2 = r.ensureOpen();
    expect(r.focus(c2.id)).toBeUndefined();
    expect(r.messageTask(r.addMessage(c2.id, 'user', 'y').id)).toBeUndefined();
  });
});

describe('ConversationRepo clamps and fresh brain sessions', () => {
  it('searchWithContext clamps a negative around to no neighbours (never an unlimited LIMIT)', () => {
    const { r } = repo();
    const c = r.ensureOpen();
    for (const t of ['a1', 'a2 alvo', 'a3']) r.addMessage(c.id, 'user', t);
    const [hit] = r.searchWithContext({ query: 'alvo', limit: 3, around: -1 });
    expect(hit!.context.map((m) => m.text)).toEqual(['a2 alvo']);
  });

  it('dropping the brain session resets a known context size and leaves an unknown one unknown', () => {
    const { r } = repo();
    const c = r.ensureOpen();
    r.clearBrainSession();
    expect(r.contextTokens(c.id)).toBeUndefined();
    r.setContextTokens(c.id, 150_000);
    r.clearBrainSession();
    expect(r.contextTokens(c.id)).toBe(0);
  });
});

describe('ConversationRepo — numeric inputs', () => {
  const seeded = () => {
    const { r } = repo();
    const c = r.ensureOpen();
    for (const t of ['nota um', 'nota dois', 'nota três']) r.addMessage(c.id, 'user', t);
    return { r, id: c.id };
  };

  it('clamps a negative, NaN or fractional count instead of handing it to SQL', () => {
    const { r, id } = seeded();
    expect(r.lastMessages(id, -1)).toEqual([]);
    expect(r.lastMessages(id, Number.NaN)).toEqual([]);
    expect(r.lastMessages(id, 2.5).map((m) => m.text)).toEqual(['nota dois', 'nota três']);
    for (const limit of [-1, Number.NaN, 1.5]) {
      expect(r.page({ limit }).messages, `page ${limit}`).toHaveLength(1);
      expect(r.search({ query: 'nota', limit }), `search ${limit}`).toHaveLength(1);
    }
    for (const around of [-1, Number.NaN]) expect(r.searchWithContext({ query: 'dois', limit: 5, around })[0]!.context).toHaveLength(1);
    expect(r.searchWithContext({ query: 'dois', limit: 5, around: 1.5 })[0]!.context).toHaveLength(3);
  });

  it('clamps the limit of a task listing too', () => {
    const store = Store.open(':memory:');
    const r = new ConversationRepo(store);
    const c = r.ensureOpen();
    store.db.prepare('UPDATE conversations SET focus_task_id = 7 WHERE id = ?').run(c.id);
    r.addMessage(c.id, 'user', 'oi');
    expect(r.search({ taskId: 7, limit: Number.NaN })).toHaveLength(1);
  });
});

describe('ConversationRepo — addMessage is atomic', () => {
  it('keeps no message when the task activity cannot be updated', () => {
    const store = Store.open(':memory:');
    const r = new ConversationRepo(store);
    const id = (
      store.db
        .prepare("INSERT INTO tasks (title, status, created_at, updated_at, last_activity_at) VALUES ('t', 'em_andamento', 1, 1, 1) RETURNING id")
        .get() as { id: number }
    ).id;
    const c = r.ensureOpen();
    r.setFocus(c.id, id);
    store.db.exec("CREATE TRIGGER block_activity BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    expect(() => r.addMessage(c.id, 'user', 'oi')).toThrow('blocked');
    expect(r.messageCount(c.id)).toBe(0);
    expect(r.search({ query: 'oi', limit: 5 })).toEqual([]);
  });
});

describe('cleanMessageText / cleanSummary — the cut', () => {
  it('never leaves half of a surrogate pair', () => {
    expect(cleanMessageText(`${'a'.repeat(MESSAGE_TEXT_MAX - 1)}😀 fim`)).toBe('a'.repeat(MESSAGE_TEXT_MAX - 1));
    expect(cleanSummary(`${'a'.repeat(SUMMARY_MAX - 1)}😀 fim`)).toBe('a'.repeat(SUMMARY_MAX - 1));
  });
});
