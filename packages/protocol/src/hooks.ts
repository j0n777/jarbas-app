import { z } from 'zod';

/** Longest `cwd` the hook forwards (jarbas-hook.mjs drops a longer one). */
export const HOOK_CWD_MAX = 4096;

/** Tool events a Claude Code hook receives on stdin (unknown fields are dropped). */
export const HookToolPayload = z.object({
  /** Claude's own session id (used to resume). */
  session_id: z.string().max(200).optional(),
  tool_name: z.string().min(1).max(128),
  tool_input: z.record(z.string(), z.unknown()),
  tool_use_id: z.string().max(200).optional(),
  /** PermissionRequest: Codex, about to ask the user for approval. */
  hook_event_name: z.enum(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest']),
  /** The shell's current folder (Claude Code sends it with every hook; forwarded for PreToolUse and PermissionRequest only). */
  cwd: z.string().min(1).max(HOOK_CWD_MAX).optional(),
});
export type HookToolPayload = z.infer<typeof HookToolPayload>;

/** Claude finished responding: no tool will run for any prompt still open. */
export const HookStopPayload = z.object({
  session_id: z.string().max(200).optional(),
  hook_event_name: z.literal('Stop'),
});
export type HookStopPayload = z.infer<typeof HookStopPayload>;

/** Every parallel tool call of a batch has finished (ran, failed or was never run). */
export const HookBatchPayload = z.object({
  session_id: z.string().max(200).optional(),
  hook_event_name: z.literal('PostToolBatch'),
});
export type HookBatchPayload = z.infer<typeof HookBatchPayload>;

/** The user submitted a prompt (a turn starts). The prompt text itself is never forwarded. */
export const HookPromptPayload = z.object({
  session_id: z.string().max(200).optional(),
  hook_event_name: z.literal('UserPromptSubmit'),
});
export type HookPromptPayload = z.infer<typeof HookPromptPayload>;

export const HookPayload = z.union([HookToolPayload, HookStopPayload, HookBatchPayload, HookPromptPayload]);
export type HookPayload = z.infer<typeof HookPayload>;

/** Body of `POST /v1/hooks/{pre-tool-use,permission-request,post-tool-use,post-tool-use-failure,post-tool-batch,stop,user-prompt-submit}`. */
export const HookRequest = z.object({ sessionId: z.string().min(1).max(128), payload: HookPayload });
export type HookRequest = z.infer<typeof HookRequest>;

export const HookDecision = z.object({ decision: z.enum(['allow', 'ask', 'deny']), reason: z.string().max(2000) });
export type HookDecision = z.infer<typeof HookDecision>;

/*
 * Hook wire authentication. The raw hook token never leaves the session's environment; both sides derive
 *   kReq  = HMAC-SHA256(token, 'jarbas-hook-req')
 *   kResp = HMAC-SHA256(token, 'jarbas-hook-resp')
 * Request:  x-jarbas-session, x-jarbas-nonce (128-bit random, hex), x-jarbas-auth = hex HMAC(kReq, nonce + '\n' + raw body).
 * Reply:    x-jarbas-mac = hex HMAC(kResp, nonce + '\n' + raw reply body).
 * Guarantee: without the token (e.g. a process squatting on the daemon port, or anything observing the
 * request) one can neither forge an accepted request nor a reply the hook accepts; replayed nonces are
 * refused. It does not protect against processes that can read the session's environment (the agent itself).
 */
export const HOOK_SESSION_HEADER = 'x-jarbas-session';
export const HOOK_NONCE_HEADER = 'x-jarbas-nonce';
export const HOOK_AUTH_HEADER = 'x-jarbas-auth';
export const HOOK_MAC_HEADER = 'x-jarbas-mac';
export const HOOK_REQ_KEY_LABEL = 'jarbas-hook-req';
export const HOOK_RESP_KEY_LABEL = 'jarbas-hook-resp';
