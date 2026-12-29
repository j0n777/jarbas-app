import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { MemoryList, MemoryProposal, MessagePage, MessageSearchResult, ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { ScriptedBrainProvider } from '../src/testing/scripted-brain';
import { connect, type TestClient } from './helpers/client';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpData(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-flow-'));
  dirs.push(base);
  return path.join(base, 'data');
}

async function boot(dataDir: string, said: string[] = []) {
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    brain: {
      createProvider: (cfg) => {
        const p = new ScriptedBrainProvider(cfg);
        const say = p.say.bind(p);
        p.say = (text) => {
          said.push(text);
          return say(text);
        };
        return p;
      },
    },
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  await ctl.request({ type: 'set_vault_settings', settings: { memoriaAuto: 'off' } }); // these tests are about the click flow (the switch off); the grounding flow is in memory-auto.test.ts
  const reader = await connect(d.port, d.readToken);
  clients.push(ctl, reader);
  await reader.waitFor((m) => m.type === 'hello');
  return { d, ctl, reader };
}

const finalText = (c: TestClient, pred: (t: string) => boolean) =>
  c.waitFor((m) => m.type === 'brain_message' && m.final && pred(m.text), 10_000) as Promise<Extract<ServerMessage, { type: 'brain_message' }>>;

describe('conversations and memory end to end (scripted brain, real MCP)', () => {
  it('remembers across conversations only what the user approved', async () => {
    const dataDir = tmpData();
    const { d, ctl } = await boot(dataDir);
    // 1. the brain proposes; nothing is stored yet
    await ctl.request({ type: 'brain_say', text: 'lembre: Prefiro respostas curtas.' });
    const proposed = (await ctl.waitFor((m) => m.type === 'memory_proposal', 10_000)) as Extract<ServerMessage, { type: 'memory_proposal' }>;
    await finalText(ctl, (t) => t.includes('aguardando aprovação do usuário'));
    expect(((await ctl.request({ type: 'list_memories' })) as MemoryList).memories).toEqual([]);
    // 2. the user approves
    await ctl.request({ type: 'resolve_memory_proposal', id: proposed.proposal.id, approve: true });
    // 3. a proposal in a turn that read the history still reaches the daemon (no tainted-turn refusal any more): with the switch off it is
    // a card that carries the untrusted-context warning, and the user refuses it
    await ctl.request({ type: 'brain_say', text: 'leia e lembre: Gosto de café.' });
    const second = (await ctl.waitFor((m) => m.type === 'memory_proposal' && m.proposal.id !== proposed.proposal.id, 10_000)) as Extract<ServerMessage, { type: 'memory_proposal' }>;
    expect(second.proposal.untrustedContext).toBe(true);
    await ctl.request({ type: 'resolve_memory_proposal', id: second.proposal.id, approve: false });
    expect(d.audit.list(1000).some((r) => r.action === 'brain_refused')).toBe(false);
    // 4. "nova conversa": closing turn, fixed summary
    expect(await ctl.request({ type: 'new_conversation' })).toBeNull();
    const rotated = ctl.messages.find((m) => m.type === 'conversation_update' && m.change.kind === 'rotated');
    expect(rotated).toMatchObject({ change: { closed: { endReason: 'manual', summary: expect.stringMatching(/^Objetivo:/) } } });
    // 5. the next conversation opens with the pack: the approved memory is there, the refused one is not
    await ctl.request({ type: 'brain_say', text: 'o que você lembra?' });
    const remembered = await finalText(ctl, (t) => t.startsWith('lembro:') || t.startsWith('não recebi'));
    expect(remembered.text).toContain('Prefiro respostas curtas.');
    expect(remembered.text).not.toContain('café');
    // 6. the history spans both conversations, with the summary
    const page = (await ctl.request({ type: 'list_messages' })) as MessagePage;
    expect(page.messages.map((m) => m.text)).toEqual(
      expect.arrayContaining(['lembre: Prefiro respostas curtas.', 'leia e lembre: Gosto de café.', 'o que você lembra?']),
    );
    expect(page.messages).toHaveLength(6);
    expect(page.conversations.find((c) => c.endedAt !== null)?.summary).toMatch(/^Objetivo:/);
    // 7. typed confirmations never reach the brain nor the history
    expect(await ctl.request({ type: 'brain_say', text: 'confirmo 99' })).toEqual({ notice: 'não há pendência #99' });
    // 8. literal, accent-insensitive search
    const found = (await ctl.request({ type: 'search_messages', query: 'cafe' })) as MessageSearchResult;
    expect(found.hits.map((h) => h.message.text)).toContain('leia e lembre: Gosto de café.');
    // 9. everything survives a restart
    await d.shutdown();
    const again = await boot(dataDir);
    expect(((await again.ctl.request({ type: 'list_messages' })) as MessagePage).messages).toHaveLength(6);
    expect(((await again.ctl.request({ type: 'list_memories' })) as MemoryList).memories.map((m) => m.text)).toEqual(['Prefiro respostas curtas.']);
    expect((await again.ctl.request({ type: 'list_memory_proposals' })) as MemoryProposal[]).toEqual([]);
  });

  it('over the real MCP route: read then propose in one turn is not refused (no taint rule): a pending card marked untrusted; the next turn proposes a clean one', async () => {
    const { d, ctl } = await boot(tmpData());
    await ctl.request({ type: 'brain_say', text: 'leia e lembre: Uso Windows.' });
    const tainted = (await ctl.waitFor((m) => m.type === 'memory_proposal', 10_000)) as Extract<ServerMessage, { type: 'memory_proposal' }>;
    expect(tainted.proposal.untrustedContext).toBe(true);
    expect(d.audit.list(1000).some((r) => r.action === 'brain_refused')).toBe(false);
    await ctl.request({ type: 'resolve_memory_proposal', id: tainted.proposal.id, approve: false });
    // a proposal in the next turn: pending the user too (the conversation read the history, so it still carries the warning)
    await ctl.request({ type: 'brain_say', text: 'lembre: Uso Windows.' });
    const proposed = (await ctl.waitFor((m) => m.type === 'memory_proposal' && m.proposal.id !== tainted.proposal.id, 10_000)) as Extract<ServerMessage, { type: 'memory_proposal' }>;
    await finalText(ctl, (t) => t === `proposta #${proposed.proposal.id} aguardando aprovação do usuário`);
    expect(proposed.proposal).toMatchObject({ status: 'pendente', operations: [{ tipo: 'adicionar', texto: 'Uso Windows.' }] });
    expect(d.memoryService!.proposals().map((p) => p.id)).toEqual([proposed.proposal.id]);
    expect(((await ctl.request({ type: 'list_memories' })) as MemoryList).memories).toEqual([]);
  });

  it('the user decision reaches the brain as a notice with the next user message (MemoryService → ConversationService)', async () => {
    const said: string[] = [];
    const { ctl } = await boot(tmpData(), said);
    await ctl.request({ type: 'brain_say', text: 'lembre: Prefiro chá.' });
    const proposed = (await ctl.waitFor((m) => m.type === 'memory_proposal', 10_000)) as Extract<ServerMessage, { type: 'memory_proposal' }>;
    await finalText(ctl, (t) => t.includes('aguardando aprovação'));
    await ctl.request({ type: 'resolve_memory_proposal', id: proposed.proposal.id, approve: true });
    await ctl.request({ type: 'brain_say', text: 'obrigado' });
    await finalText(ctl, (t) => t === 'ok: obrigado');
    expect(said.at(-1)).toMatch(new RegExp(`^\\[sistema Jarbas: canal texto · [^\\]]+\\]\\n\\[sistema Jarbas: proposta de memória #${proposed.proposal.id} aprovada pelo usuário \\(#\\d+\\)\\]\\nobrigado$`));
    // once only, and never in the history
    await ctl.request({ type: 'brain_say', text: 'e agora' });
    await finalText(ctl, (t) => t === 'ok: e agora');
    expect(said.at(-1)).toMatch(/^\[sistema Jarbas: canal texto · [^\]]+\]\ne agora$/); // the channel marker only, no decision notice
    const page = (await ctl.request({ type: 'list_messages' })) as MessagePage;
    expect(page.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['lembre: Prefiro chá.', 'obrigado', 'e agora']);
  });

  it('read clients never receive brain_*, memory_* or conversation_* pushes through the real broadcast', async () => {
    const { ctl, reader } = await boot(tmpData());
    await ctl.request({ type: 'brain_say', text: 'lembre: Gosto de mapas.' });
    const proposed = (await ctl.waitFor((m) => m.type === 'memory_proposal', 10_000)) as Extract<ServerMessage, { type: 'memory_proposal' }>;
    await finalText(ctl, (t) => t.includes('aguardando aprovação'));
    await ctl.request({ type: 'resolve_memory_proposal', id: proposed.proposal.id, approve: true });
    await ctl.request({ type: 'add_memory', category: 'fato', text: 'Mora no Brasil.' });
    expect(await ctl.request({ type: 'new_conversation' })).toBeNull();
    await ctl.request({ type: 'brain_say', text: 'oi' });
    await finalText(ctl, (t) => t === 'ok: oi');
    const page = (await ctl.request({ type: 'list_messages' })) as MessagePage;
    await ctl.request({ type: 'delete_conversation', id: page.current!.id });
    // the control client got every kind…
    const ctlTypes = new Set(ctl.messages.map((m) => m.type));
    for (const t of ['memory_proposal', 'memory_proposal_resolved', 'memory_update', 'conversation_update', 'brain_message', 'brain_status'] as const) {
      expect(ctlTypes.has(t), t).toBe(true);
    }
    // …the read client none (a round trip after everything: whatever was sent to it has arrived)
    await reader.request({ type: 'health' });
    const leaked = reader.messages.filter((m) => /^(brain_|memory_|conversation_)/.test(m.type)).map((m) => m.type);
    expect(leaked).toEqual([]);
  });

  it('history routes are control-only; deleting forgets the open conversation; the audit keeps only counts', async () => {
    const { d, ctl, reader } = await boot(tmpData());
    await ctl.request({ type: 'brain_say', text: 'falamos do avião azul' });
    await finalText(ctl, (t) => t === 'ok: falamos do avião azul');
    const page = (await ctl.request({ type: 'list_messages' })) as MessagePage;
    expect(page.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'falamos do avião azul'],
      ['jarbas', 'ok: falamos do avião azul'],
    ]);
    for (const req of [{ type: 'list_messages' }, { type: 'search_messages', query: 'x' }, { type: 'delete_all_history' }, { type: 'new_conversation' }] as const) {
      await expect(reader.request(req), req.type).rejects.toThrow('forbidden');
    }
    expect(await ctl.request({ type: 'delete_conversation', id: page.current!.id })).toEqual({ messages: 2 });
    expect(await ctl.request({ type: 'search_messages', query: 'aviao' })).toEqual({ hits: [] });
    await ctl.request({ type: 'brain_say', text: 'de novo' });
    await finalText(ctl, (t) => t === 'ok: de novo');
    expect(await ctl.request({ type: 'delete_all_history' })).toEqual({ conversations: 1, messages: 2 });
    const rows = d.audit.list(1000).filter((r) => r.action === 'conversation_deleted' || r.action === 'history_deleted');
    expect(rows.map((r) => JSON.parse(r.detail))).toEqual([{ messages: 2 }, { conversations: 1, messages: 2 }]);
    expect(JSON.stringify(rows)).not.toContain('avião');
    await reader.request({ type: 'health' });
    expect(reader.messages.some((m) => m.type.startsWith('conversation_'))).toBe(false);
  });

  it('a session id saved by Plan 2B (kv brain:session) is adopted by the open conversation once', async () => {
    const dataDir = tmpData();
    const first = await boot(dataDir);
    await first.d.shutdown();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'));
    db.prepare("INSERT INTO kv (key, value) VALUES ('brain:session', '2f0e3c1a-0b7d-4a8e-9a39-3f7a3c0d9b11')").run();
    db.close();
    const { ctl } = await boot(dataDir);
    const page = (await ctl.request({ type: 'list_messages' })) as MessagePage;
    expect(page.current).not.toBeNull(); // an open conversation now holds the legacy id
    const check = new DatabaseSync(path.join(dataDir, 'jarbas.db'));
    expect(check.prepare("SELECT value FROM kv WHERE key = 'brain:session'").get()).toBeUndefined();
    expect(check.prepare('SELECT brain_session_id AS s FROM conversations').get()).toEqual({ s: '2f0e3c1a-0b7d-4a8e-9a39-3f7a3c0d9b11' });
    check.close();
  });
});
