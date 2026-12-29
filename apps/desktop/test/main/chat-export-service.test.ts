import { CHAT_EXPORT_BATCH_BYTES, CHAT_EXPORT_BATCH_MAX, CHAT_EXPORT_MAX, ChatConversation, EXTERNAL_TITLE_MAX, HANDOFF_EXCERPT_MAX } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { ChatExportError } from '../../src/main/external/chat-export';
import { ChatExportService, chatConversationBytes, chatExportBatches } from '../../src/main/external/chat-export-service';
import type { MainToRenderer } from '../../src/shared/ipc';

const conv = (i: number): ChatConversation => ({ externalId: `c${i}`, title: `conversa ${i}`, startedAt: 1, updatedAt: 2, messages: 1, excerpt: `Usuário: ${i}` });
const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(o: { file?: string | undefined; read?: (file: string) => ChatConversation[]; registerFails?: boolean } = {}) {
  const sent: MainToRenderer[] = [];
  const registered: { replace: boolean; n: number }[] = [];
  const batches: ChatConversation[][] = [];
  const s = new ChatExportService({
    bridge: {
      registerChatExport: async (replace, conversations) => {
        if (o.registerFails) throw new Error('sem conexão com o Jarbas');
        registered.push({ replace, n: conversations.length });
        batches.push([...conversations]);
        return { registered: conversations.length };
      },
      send: (m) => {
        sent.push(m);
        return true;
      },
    },
    pickFile: async () => o.file,
    read: o.read ?? (() => [conv(1), conv(2)]),
    now: () => 777,
    log: () => {},
  });
  const states = () => sent.flatMap((m) => (m.type === 'external_state' ? [m.state.chatExport] : []));
  return { s, sent, registered, batches, states };
}

/** A conversation at the schema's limits whose JSON is as large as possible per character (CJK: 3 bytes in UTF-8). */
const cjk = (i: number): ChatConversation => ({
  externalId: `cjk-${i}`,
  title: '漢'.repeat(EXTERNAL_TITLE_MAX),
  startedAt: 1,
  updatedAt: 2,
  messages: 1,
  excerpt: '漢'.repeat(HANDOFF_EXCERPT_MAX),
});
/** The whole register_chat_export message as the bridge would send it (the daemon's cap applies to this). */
const messageBytes = (conversations: readonly ChatConversation[]) =>
  Buffer.byteLength(JSON.stringify({ type: 'register_chat_export', reqId: 'r-000000000000', replace: false, conversations }), 'utf8');
const ONE_MIB = 1024 * 1024;

describe('chatExportBatches (Plan 3S-2: sized by bytes, not only by count)', () => {
  it('max-length CJK excerpts: 20 of them would pass 1 MiB; every batch stays under CHAT_EXPORT_BATCH_BYTES, in order, none lost', () => {
    const all = Array.from({ length: 45 }, (_, i) => cjk(i));
    // the bug this guards: a count-only batch of 20 is over the daemon's payload cap
    expect(messageBytes(all.slice(0, CHAT_EXPORT_BATCH_MAX))).toBeGreaterThan(ONE_MIB);
    const batches = chatExportBatches(all);
    expect(batches.length).toBeGreaterThan(Math.ceil(45 / CHAT_EXPORT_BATCH_MAX));
    for (const b of batches) {
      expect(b.length).toBeGreaterThan(0);
      expect(b.length).toBeLessThanOrEqual(CHAT_EXPORT_BATCH_MAX);
      expect(b.reduce((n, c) => n + chatConversationBytes(c), 0)).toBeLessThanOrEqual(CHAT_EXPORT_BATCH_BYTES);
      expect(messageBytes(b)).toBeLessThan(ONE_MIB);
    }
    expect(batches.flat().map((c) => c.externalId)).toEqual(all.map((c) => c.externalId));
  });
  it('small conversations: still at most CHAT_EXPORT_BATCH_MAX per batch', () => {
    const batches = chatExportBatches(Array.from({ length: 45 }, (_, i) => conv(i)));
    expect(batches.map((b) => b.length)).toEqual([CHAT_EXPORT_BATCH_MAX, CHAT_EXPORT_BATCH_MAX, 5]);
    expect(chatExportBatches([])).toEqual([]);
  });
  it('a schema-valid conversation is always far under 1 MiB alone (worst case: every character escaped to 6 bytes)', () => {
    const worst: ChatConversation = { ...cjk(0), title: '\u0001'.repeat(EXTERNAL_TITLE_MAX), excerpt: '\u0001'.repeat(HANDOFF_EXCERPT_MAX) };
    expect(ChatConversation.safeParse(worst).success).toBe(true);
    expect(ChatConversation.safeParse(cjk(0)).success).toBe(true);
    expect(messageBytes([worst])).toBeLessThan(ONE_MIB);
    expect(messageBytes([cjk(0)])).toBeLessThan(ONE_MIB);
    // so it fits the budget too: the "alone" rule below is a safety net, never the normal path
    expect(chatConversationBytes(worst)).toBeLessThan(CHAT_EXPORT_BATCH_BYTES);
  });
  it('a conversation over the budget by itself goes alone (between its neighbours, order kept)', () => {
    const big: ChatConversation = { ...conv(99), excerpt: 'x'.repeat(CHAT_EXPORT_BATCH_BYTES + 10) };
    const batches = chatExportBatches([conv(1), big, conv(2)]);
    expect(batches.map((b) => b.map((c) => c.externalId))).toEqual([['c1'], ['c99'], ['c2']]);
  });
  it('the service registers CJK exports in byte-bounded batches (first replaces); the count shown is the total', async () => {
    const t = setup({ file: 'D:\\x.json', read: () => Array.from({ length: 45 }, (_, i) => cjk(i)) });
    t.s.onRenderer({ type: 'chat_export_pick' });
    for (let i = 0; i < 30; i++) await flush();
    expect(t.batches.length).toBeGreaterThan(3);
    for (const b of t.batches) expect(messageBytes(b)).toBeLessThan(ONE_MIB);
    expect(t.registered.map((r) => r.replace)).toEqual(t.batches.map((_, i) => i === 0));
    expect(t.registered.reduce((n, r) => n + r.n, 0)).toBe(45);
    expect(t.states().at(-1)).toEqual({ busy: false, conversations: 45, at: 777 });
  });
});

describe('ChatExportService (Plan 3S-2)', () => {
  it('pick → read → register in batches (first replace) → external_state with the count; the daemon never gets a path', async () => {
    const t = setup({ file: 'D:\\exp\\conversations.json', read: () => Array.from({ length: 45 }, (_, i) => conv(i)) });
    t.s.onRenderer({ type: 'chat_export_pick' });
    await flush();
    await flush();
    expect(t.registered).toEqual([{ replace: true, n: CHAT_EXPORT_BATCH_MAX }, { replace: false, n: CHAT_EXPORT_BATCH_MAX }, { replace: false, n: 5 }]);
    expect(t.states().at(0)).toEqual({ busy: true, conversations: 0 });
    expect(t.states().at(-1)).toEqual({ busy: false, conversations: 45, at: 777 });
    expect(JSON.stringify(t.sent)).not.toContain('conversations.json');
  });
  it('hasConversation: only the ids of the last accepted export (case-insensitive); nothing before an import', async () => {
    const UUID = '4d5e6f70-8192-4a0b-8c1d-3e4f5a6b7c8d';
    const t = setup({ file: 'D:\\x.json', read: () => [{ ...conv(1), externalId: UUID }] });
    expect(t.s.hasConversation(UUID)).toBe(false);
    t.s.onRenderer({ type: 'chat_export_pick' });
    await flush();
    await flush();
    expect(t.s.hasConversation(UUID)).toBe(true);
    expect(t.s.hasConversation(UUID.toUpperCase())).toBe(true);
    expect(t.s.hasConversation('0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d')).toBe(false);
  });
  it('linkRefused: external_state carries linkRefusedAt (a timestamp only), kept across later chat states', async () => {
    const t = setup({ file: 'D:\\x.json' });
    t.s.linkRefused();
    expect(t.sent.at(-1)).toEqual({ type: 'external_state', state: { chatExport: { busy: false, conversations: 0 }, linkRefusedAt: 777 } });
    t.s.onRenderer({ type: 'chat_export_pick' });
    await flush();
    await flush();
    expect(t.s.state).toEqual({ chatExport: { busy: false, conversations: 2, at: 777 }, linkRefusedAt: 777 });
  });
  it('cancelled picker: nothing happens; a refused file keeps the previous count and shows the code', async () => {
    const none = setup({ file: undefined });
    none.s.onRenderer({ type: 'chat_export_pick' });
    await flush();
    expect(none.registered).toEqual([]);
    expect(none.states()).toEqual([]);
    const bad = setup({
      file: 'D:\\x.json',
      read: () => {
        throw new ChatExportError('too_large');
      },
    });
    bad.s.onRenderer({ type: 'chat_export_pick' });
    await flush();
    expect(bad.registered).toEqual([]);
    expect(bad.states().at(-1)).toEqual({ busy: false, conversations: 0, at: 777, error: 'too_large' });
    const down = setup({ file: 'D:\\x.json', registerFails: true });
    down.s.onRenderer({ type: 'chat_export_pick' });
    await flush();
    expect(down.states().at(-1)).toEqual({ busy: false, conversations: 0, at: 777, error: 'daemon_unavailable' });
  });
  it('a second pick while busy is ignored; resend repeats the state; a reconnect registers the last set again', async () => {
    const t = setup({ file: 'D:\\x.json', read: () => [conv(1)] });
    t.s.onRenderer({ type: 'chat_export_pick' });
    t.s.onRenderer({ type: 'chat_export_pick' });
    await flush();
    await flush();
    expect(t.registered).toEqual([{ replace: true, n: 1 }]);
    t.s.resend();
    expect(t.states().at(-1)).toEqual({ busy: false, conversations: 1, at: 777 });
    t.s.onDaemonConnected();
    await flush();
    expect(t.registered).toEqual([{ replace: true, n: 1 }, { replace: true, n: 1 }]);
    // nothing to re-register before any import
    const fresh = setup();
    fresh.s.onDaemonConnected();
    await flush();
    expect(fresh.registered).toEqual([]);
  });
  it('a reconnect while an import runs re-registers once it ends (batches never interleave)', async () => {
    const t = setup({ file: 'D:\\x.json', read: () => [conv(1), conv(2)] });
    t.s.onRenderer({ type: 'chat_export_pick' });
    t.s.onDaemonConnected(); // the pick is still waiting for the picker
    await flush();
    await flush();
    await flush();
    expect(t.registered).toEqual([{ replace: true, n: 2 }, { replace: true, n: 2 }]);
  });
  it('over CHAT_EXPORT_MAX: only the most recent ones go (the count is what the daemon holds)', async () => {
    const many = Array.from({ length: CHAT_EXPORT_MAX + 3 }, (_, i) => ({ ...conv(i), updatedAt: i }));
    const t = setup({ file: 'D:\\x.json', read: () => many });
    t.s.onRenderer({ type: 'chat_export_pick' });
    for (let i = 0; i < 30; i++) await flush();
    expect(t.registered.reduce((n, r) => n + r.n, 0)).toBe(CHAT_EXPORT_MAX);
    expect(t.registered.filter((r) => r.replace)).toHaveLength(1);
    expect(t.states().at(-1)).toEqual({ busy: false, conversations: CHAT_EXPORT_MAX, at: 777 });
  });
});
