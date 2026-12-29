import { BrainRequest, MemoryProposal, PermissionCard, type ServerMessage } from '@jarbas/protocol';
import { z } from 'zod';

/**
 * The three list answers as the pushes that seed the thumbs-up tracker. FAIL CLOSED: any list that does not parse throws, so
 * the caller never marks the card list as known from a partial answer (a missing list would look like "no other card").
 */
export function seedPendingCards(requests: unknown, cards: unknown, proposals: unknown): ServerMessage[] {
  const out: ServerMessage[] = [];
  for (const r of z.array(BrainRequest).parse(requests)) out.push({ type: 'brain_request', request: r });
  for (const c of z.array(PermissionCard).parse(cards)) out.push({ type: 'permission_card', card: c });
  for (const p of z.array(MemoryProposal).parse(proposals)) if (p.status === 'pendente') out.push({ type: 'memory_proposal', proposal: p });
  return out;
}
