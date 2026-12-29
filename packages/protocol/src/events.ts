import { z } from 'zod';
import { SessionStatus } from './session';

export const PermissionRequest = z.object({
  id: z.string().min(1).max(128),
  tool: z.string().min(1).max(128),
  input: z.record(z.string(), z.unknown()),
  summary: z.string().max(2000),
});
export type PermissionRequest = z.infer<typeof PermissionRequest>;

export const PermissionDecision = z.object({
  behavior: z.enum(['allow', 'deny']),
  message: z.string().max(2000).optional(),
});
export type PermissionDecision = z.infer<typeof PermissionDecision>;

export const SessionEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('output'), stream: z.enum(['stdout', 'assistant', 'system', 'user']), text: z.string() }),
  z.object({ type: z.literal('tool_use'), tool: z.string(), input: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('permission_request'), request: PermissionRequest }),
  z.object({
    type: z.literal('permission_resolved'),
    requestId: z.string(),
    decision: PermissionDecision,
    decidedBy: z.enum(['rule', 'user', 'system']),
    rule: z.string().optional(),
  }),
  z.object({ type: z.literal('status'), status: SessionStatus }),
  z.object({ type: z.literal('error'), message: z.string(), code: z.string().optional() }),
  z.object({ type: z.literal('done'), summary: z.string().optional() }),
]);
export type SessionEvent = z.infer<typeof SessionEvent>;

export const StoredEvent = z.object({
  seq: z.number().int().positive(),
  sessionId: z.string(),
  ts: z.number().int(),
  event: SessionEvent,
});
export type StoredEvent = z.infer<typeof StoredEvent>;
