import { type MemoryCategory, MemoryDiscard, MemoryList, MemoryWriteResult, SoulText } from '@jarbas/protocol';
import { z } from 'zod';
import type { Rpc } from '../rpc';

/** Memory, proposal and Alma requests over the request channel (answers validated). */
export const memoryActions = (rpc: Rpc) => ({
  resolve: (id: number, approve: boolean) => rpc.request({ type: 'resolve_memory_proposal', id, approve }),
  add: async (category: MemoryCategory, text: string) => MemoryWriteResult.parse(await rpc.request({ type: 'add_memory', category, text })),
  update: async (id: number, text: string, category?: MemoryCategory) =>
    MemoryWriteResult.parse(await rpc.request({ type: 'update_memory', id, text, ...(category ? { category } : {}) })),
  remove: (id: number) => rpc.request({ type: 'delete_memory', id }),
  history: async () => MemoryList.parse(await rpc.request({ type: 'list_memories', includeSuperseded: true })),
  /** "Descartadas pelo Jarbas": what the grounding check did not let in (read-only), and the one-click restore. */
  discards: async () => z.array(MemoryDiscard).parse(await rpc.request({ type: 'list_memory_discards' })),
  restoreDiscard: async (id: number) => MemoryList.parse(await rpc.request({ type: 'restore_memory_discard', id })),
  getSoul: async () => SoulText.parse(await rpc.request({ type: 'get_soul' })).text,
  setSoul: async (text: string) => SoulText.parse(await rpc.request({ type: 'set_soul', text })).text,
});
export type MemoryActions = ReturnType<typeof memoryActions>;
