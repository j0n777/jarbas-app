import { z } from 'zod';

/** Limits shared by the daemon, the console and the desktop (spec 3M §2, §4). */
export const MEMORY_TEXT_MAX = 200;
export const MEMORY_REASON_MAX = 200;
export const MEMORY_MAX_ACTIVE = 100;
export const MEMORY_MAX_CHARS = 20_000;
export const SOUL_MAX = 2000;
export const MESSAGE_TEXT_MAX = 20_000;
export const SUMMARY_MAX = 2500;
/** Raw text a client may send for a memory; the daemon cleans it and enforces MEMORY_TEXT_MAX with a PT-BR reason. */
export const MEMORY_INPUT_MAX = 1000;

const id = z.number().int().positive();
const ts = z.number().int().nonnegative();
const conversationId = z.string().min(1).max(64);

export const MemoryCategory = z.enum(['preferencia', 'pessoa', 'projeto', 'regra', 'fato']);
export type MemoryCategory = z.infer<typeof MemoryCategory>;
export const MEMORY_CATEGORIES: readonly MemoryCategory[] = MemoryCategory.options;

export const MemoryStatus = z.enum(['ativa', 'substituida']);
export type MemoryStatus = z.infer<typeof MemoryStatus>;

export const Memory = z.object({
  id,
  category: MemoryCategory,
  text: z.string().max(MEMORY_TEXT_MAX),
  status: MemoryStatus,
  createdAt: ts,
  approvedAt: ts,
  supersededAt: ts.nullable(),
  supersededBy: id.nullable(),
  sourceConversationId: conversationId.nullable(),
});
export type Memory = z.infer<typeof Memory>;

export const MemoryUsage = z.object({
  chars: z.number().int().nonnegative(),
  maxChars: z.number().int().positive(),
  count: z.number().int().nonnegative(),
  maxCount: z.number().int().positive(),
});
export type MemoryUsage = z.infer<typeof MemoryUsage>;

export const MemoryList = z.object({ memories: z.array(Memory), usage: MemoryUsage });
export type MemoryList = z.infer<typeof MemoryList>;

const Previous = z.object({ categoria: MemoryCategory, texto: z.string().max(MEMORY_TEXT_MAX) });
const opText = z.string().min(1).max(MEMORY_TEXT_MAX);

/** A proposal operation as stored: replace/remove keep the text they change (`anterior`) for the old → new view. */
export const ProposalOp = z.discriminatedUnion('tipo', [
  z.object({ tipo: z.literal('adicionar'), categoria: MemoryCategory, texto: opText }),
  z.object({ tipo: z.literal('substituir'), id, categoria: MemoryCategory, texto: opText, anterior: Previous }),
  z.object({ tipo: z.literal('remover'), id, anterior: Previous }),
]);
export type ProposalOp = z.infer<typeof ProposalOp>;

export const ProposalStatus = z.enum(['pendente', 'aprovada', 'recusada', 'expirada']);
export type ProposalStatus = z.infer<typeof ProposalStatus>;
export const ProposalResolvedBy = z.enum(['user', 'timeout', 'stale']);
export type ProposalResolvedBy = z.infer<typeof ProposalResolvedBy>;

export const MemoryProposal = z.object({
  id,
  status: ProposalStatus,
  operations: z.array(ProposalOp).min(1).max(10),
  reason: z.string().max(MEMORY_REASON_MAX),
  createdAt: ts,
  expiresAt: ts,
  resolvedAt: ts.nullable(),
  sourceConversationId: conversationId.nullable(),
  /**
   * Made in a conversation whose brain got untrusted content back from `read_session` or `buscar_conversas` (ASI06
   * provenance). The opening pack alone never sets it: it only taints its own turn.
   */
  untrustedContext: z.boolean(),
});
export type MemoryProposal = z.infer<typeof MemoryProposal>;

/**
 * Why the Jarbas did not keep a proposal on its own (the grounding check, which replaced the user's click): the user's
 * own words did not support it (`nao_apoiada`), the checker was not sure (`incerta`), or there was no usable check.
 */
export const DiscardCode = z.enum(['nao_apoiada', 'incerta', 'sem_verificador', 'limite_diario', 'verificador_falhou', 'verificador_invalido', 'regra_de_seguranca']);
export type DiscardCode = z.infer<typeof DiscardCode>;

/** A proposal the grounding check did not let in: read-only history, restorable with one click. */
export const MemoryDiscard = z.object({
  id,
  createdAt: ts,
  origin: z.enum(['brain', 'reflection']),
  code: DiscardCode,
  operations: z.array(ProposalOp).min(1).max(10),
  restoredAt: ts.nullable(),
});
export type MemoryDiscard = z.infer<typeof MemoryDiscard>;

/** Why a conversation was closed: the 04:00 boundary, a full context, too many messages, or the user. */
export const ConversationEndReason = z.enum(['daily', 'context', 'message_count', 'manual']);
export type ConversationEndReason = z.infer<typeof ConversationEndReason>;

export const ConversationInfo = z.object({
  id: conversationId,
  startedAt: ts,
  endedAt: ts.nullable(),
  endReason: ConversationEndReason.nullable(),
  summary: z.string().max(SUMMARY_MAX).nullable(),
});
export type ConversationInfo = z.infer<typeof ConversationInfo>;

export const MessageRole = z.enum(['user', 'jarbas']);
export type MessageRole = z.infer<typeof MessageRole>;

export const ConversationMessage = z.object({ id, conversationId, ts, role: MessageRole, text: z.string().max(MESSAGE_TEXT_MAX) });
export type ConversationMessage = z.infer<typeof ConversationMessage>;

/** Result of `list_messages`: messages oldest first, the conversations they belong to, the open one. */
export const MessagePage = z.object({
  messages: z.array(ConversationMessage),
  conversations: z.array(ConversationInfo),
  current: ConversationInfo.nullable(),
  hasMore: z.boolean(),
});
export type MessagePage = z.infer<typeof MessagePage>;

export const MessageSearchResult = z.object({ hits: z.array(z.object({ message: ConversationMessage, conversation: ConversationInfo })) });
export type MessageSearchResult = z.infer<typeof MessageSearchResult>;

export const ConversationChange = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('message'), message: ConversationMessage }),
  z.object({ kind: z.literal('rotated'), closed: ConversationInfo }),
  z.object({ kind: z.literal('deleted'), conversationId }),
  z.object({ kind: z.literal('cleared') }),
]);
export type ConversationChange = z.infer<typeof ConversationChange>;

/** Result of `add_memory` / `update_memory`: the scan only warns when the user writes. */
export const MemoryWriteResult = z.object({ memory: Memory, warnings: z.array(z.string().max(300)) });
export type MemoryWriteResult = z.infer<typeof MemoryWriteResult>;

/**
 * Result of `brain_say`: null, or a system notice when the text was a typed `confirmo N` / `recuso N`, or `routine`: the id (from the
 * catalog the client sent) of the phrase routine the router picked; the client runs it and the brain gets nothing.
 */
export const BrainSayResult = z.object({ notice: z.string().max(500).optional(), routine: z.string().regex(/^[a-z0-9-]{1,32}$/).optional() }).nullable();
export type BrainSayResult = z.infer<typeof BrainSayResult>;

export const SoulText = z.object({ text: z.string().max(SOUL_MAX) });
export type SoulText = z.infer<typeof SoulText>;
