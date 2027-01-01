import { z } from 'zod';

/*
 * Remote access (the phone). The desktop runs a gateway on 127.0.0.1, off by default, that Tailscale Serve publishes to
 * the user's own tailnet. The gateway talks to the daemon with a `remote` credential: a closed list of messages, checked
 * by the DAEMON, so a flaw in the gateway never reaches control. The phone never sees any daemon credential.
 */
export const REMOTE_TEXT_MAX = 4000;
export const REMOTE_DEVICES_MAX = 10;
export const REMOTE_PAIR_TTL_MS = 2 * 60_000;
export const REMOTE_SESSION_TTL_MS = 12 * 60 * 60_000;

/** The daemon refuses a remote client's answer with this (the phone shows "só no PC"). */
export const REMOTE_PC_ONLY = 'só no PC';

const reqId = z.string().min(1);
/** All control only. */
export const RemoteMessages = [
  /** A fresh `remote` credential (memory only); every older one dies and its connections close. Answers { token }. */
  z.object({ type: z.literal('remote_access_open'), reqId }).strict(),
  /** Kills the credential and closes its connections. Answers null. */
  z.object({ type: z.literal('remote_access_close'), reqId }).strict(),
  /** "Aprovar destrutivo pelo celular": off by default. Answers { on }. */
  z.object({ type: z.literal('set_remote_risk'), reqId, on: z.boolean() }).strict(),
  z.object({ type: z.literal('get_remote_risk'), reqId }).strict(),
] as const;

/* ---- phone <-> gateway: JSON over HTTPS, same origin; `/api/events` is SSE ---- */
export const RemoteCard = z
  .object({
    id: z.string().min(1).max(200),
    kind: z.enum(['permission', 'brain']),
    number: z.number().int().positive().optional(),
    agent: z.string().max(40),
    /** UNTRUSTED plain text. */
    title: z.string().max(200),
    /** The WHOLE request, never cut silently: `truncated` means it can only be approved on the PC. UNTRUSTED. */
    body: z.string().max(8000),
    truncated: z.boolean(),
    risk: z.boolean(),
    /** Whether the phone may approve it (a refusal is always allowed). */
    canApprove: z.boolean(),
    expiresAt: z.number().int().optional(),
  })
  .strict();
export type RemoteCard = z.infer<typeof RemoteCard>;
export const RemoteSession = z.object({ id: z.string(), title: z.string().max(200), agent: z.string().max(40), status: z.string().max(40), updatedAt: z.number().int(), canWrite: z.boolean() }).strict();
export type RemoteSession = z.infer<typeof RemoteSession>;
export const RemoteTask = z.object({ id: z.string(), title: z.string().max(300), status: z.string().max(40) }).strict();
export type RemoteTask = z.infer<typeof RemoteTask>;
export const RemoteChatLine = z.object({ id: z.string(), from: z.enum(['user', 'jarbas']), text: z.string().max(20_000), at: z.number().int() }).strict();
export type RemoteChatLine = z.infer<typeof RemoteChatLine>;
/** GET /api/state, and the SSE event `state` on every change. */
export const RemoteState = z
  .object({
    pc: z.object({ name: z.string().max(80), daemon: z.boolean(), at: z.number().int() }).strict(),
    sessions: z.array(RemoteSession).max(200),
    tasks: z.array(RemoteTask).max(200),
    cards: z.array(RemoteCard).max(100),
    chat: z.array(RemoteChatLine).max(100),
    busy: z.boolean(),
  })
  .strict();
export type RemoteState = z.infer<typeof RemoteState>;

/** Fixed push payloads: a kind and nothing else. The words live in the PWA, never in the push. */
export const RemotePush = z.object({ kind: z.enum(['card', 'done', 'test']) }).strict();
export type RemotePush = z.infer<typeof RemotePush>;
