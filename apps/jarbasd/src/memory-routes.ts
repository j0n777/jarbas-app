import type { AuditActor, ConversationRepo, SoulRepo } from '@jarbas/core';
import type { ClientMessage } from '@jarbas/protocol';
import type { ConversationService } from './conversation-service';
import type { MemoryService } from './memory-service';

export type MemoryMessage = Extract<
  ClientMessage,
  { type: 'list_memories' | 'add_memory' | 'update_memory' | 'delete_memory' | 'list_memory_proposals' | 'resolve_memory_proposal' | 'list_memory_discards' | 'restore_memory_discard' | 'get_soul' | 'set_soul' }
>;

export interface MemoryRouteDeps {
  memory: MemoryService;
  soul: SoulRepo;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
}

/** Control-only memory and Alma messages (the server's capability check runs first). Errors are PT-BR. */
export function handleMemoryMessage(msg: MemoryMessage, d: MemoryRouteDeps): unknown {
  switch (msg.type) {
    case 'list_memories':
      return d.memory.list(msg.includeSuperseded === true);
    case 'add_memory':
      return d.memory.add(msg.category, msg.text);
    case 'update_memory':
      return d.memory.update(msg.id, msg.text, msg.category);
    case 'delete_memory':
      return d.memory.delete(msg.id);
    case 'list_memory_proposals':
      return d.memory.proposals();
    case 'resolve_memory_proposal':
      return d.memory.resolve(msg.id, msg.approve, 'click');
    case 'list_memory_discards':
      return d.memory.discards();
    case 'restore_memory_discard':
      return d.memory.restoreDiscard(msg.id);
    case 'get_soul':
      return { text: d.soul.get() };
    case 'set_soul': {
      const text = d.soul.set(msg.text);
      d.audit('user', 'soul_updated', { chars: text.length });
      return { text };
    }
  }
}

export type ConversationRouteMessage = Extract<
  ClientMessage,
  { type: 'list_messages' | 'search_messages' | 'delete_conversation' | 'delete_all_history' | 'new_conversation' }
>;

/** Control-only history messages (spec 3M §6). */
export async function handleConversationMessage(
  msg: ConversationRouteMessage,
  d: { service: ConversationService; repo: ConversationRepo },
): Promise<unknown> {
  switch (msg.type) {
    case 'list_messages':
      return d.repo.page({ ...(msg.before !== undefined ? { before: msg.before } : {}), limit: msg.limit });
    case 'search_messages':
      return {
        hits: d.repo.search({
          query: msg.query,
          limit: msg.limit,
          ...(msg.since !== undefined ? { since: msg.since } : {}),
          ...(msg.until !== undefined ? { until: msg.until } : {}),
        }),
      };
    case 'delete_conversation':
      return d.service.deleteConversation(msg.id);
    case 'delete_all_history':
      return d.service.deleteAll();
    case 'new_conversation':
      await d.service.newConversation('user');
      return null;
  }
}
