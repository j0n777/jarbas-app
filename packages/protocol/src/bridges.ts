import { z } from 'zod';
import { BrainApiKeyField } from './brain-provider';

/*
 * Bridges to other agents (Hermes, Grok Bot, Muse). Everything here is a fixed shape:
 * ids, codes, counts and booleans. A message, a reply, a title or a path never travels in a BridgeWait.
 */

export const BridgeId = z.enum(['hermes', 'grok', 'muse']);
export type BridgeId = z.infer<typeof BridgeId>;

/** The longest text one bridge message may carry (the Hermes bridge, the policy and the UI agree on it). */
export const BRIDGE_TEXT_MAX = 4000;
/** A Hermes session id (opaque; never starts with "-", so it can never be read as a flag). */
export const HERMES_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,79}$/;
/** A Hermes profile id (never starts with "-"). */
export const HERMES_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** One wait for a bridge answer: shown while it lasts, closed by exactly one final state. */
export const BridgeWait = z
  .object({
    id: z.string().min(1).max(64),
    bridge: BridgeId,
    /** The profile id the text went to; never user text. */
    target: z.string().max(80).optional(),
    origin: z.enum(['brain', 'user']),
    state: z.enum(['waiting', 'done', 'timeout', 'failed', 'cancelled']),
    startedAt: z.number().int(),
    limitMs: z.number().int(),
  })
  .strict();
export type BridgeWait = z.infer<typeof BridgeWait>;

export const BridgeAvailability = z.object({
  available: z.boolean(),
  version: z.string().max(40).optional(),
  /** A fixed PT-BR reason when it is not available. */
  reason: z.string().max(200).optional(),
});
export type BridgeAvailability = z.infer<typeof BridgeAvailability>;

/** `grok` and `muse` are absent in a daemon without those bridges. */
export const BridgesState = z.object({
  hermes: BridgeAvailability,
  grok: BridgeAvailability.optional(),
  muse: BridgeAvailability.optional(),
});
export type BridgesState = z.infer<typeof BridgesState>;

export const HermesProfileView = z.object({ name: z.string().regex(HERMES_PROFILE_ID_RE), label: z.string().max(200), model: z.string().max(80).optional() });
export const HermesProfiles = z.object({ profiles: z.array(HermesProfileView).max(50) });
export type HermesProfiles = z.infer<typeof HermesProfiles>;

export const HermesSessionView = z.object({ id: z.string().regex(HERMES_SESSION_ID_RE), label: z.string().max(200) });
export const HermesSessions = z.object({ sessions: z.array(HermesSessionView).max(50) });
export type HermesSessions = z.infer<typeof HermesSessions>;

export const HermesAskResult = z.object({
  reply: z.string().max(8000),
  sessionId: z.string().regex(HERMES_SESSION_ID_RE).optional(),
  continued: z.boolean(),
});
export type HermesAskResult = z.infer<typeof HermesAskResult>;

export const BridgeWaits = z.object({ waits: z.array(BridgeWait).max(100) });
export type BridgeWaits = z.infer<typeof BridgeWaits>;

/*
 * Grok Bot: the official routine webhook (POST + Bearer key). The key only travels in (`grok_set_key`, never back, never to the
 * brain); of the webhook address only the host is ever shown. An accepted POST means a run started, not that it finished.
 */
export const GROK_URL_MAX = 500;
export const GrokStatusView = z.object({
  configured: z.boolean(),
  enabled: z.boolean(),
  host: z.string().max(253).optional(),
  hasKey: z.boolean(),
  /** The optional return path: a loopback listener the user exposes under a public https address of their own. */
  callback: z.object({ listening: z.boolean(), port: z.number().int().optional(), hasPublicBase: z.boolean() }),
});
export type GrokStatusView = z.infer<typeof GrokStatusView>;
/** Absent = unchanged; `null` = cleared. */
export const GrokSettingsPatch = z
  .object({
    enabled: z.boolean().optional(),
    webhookUrl: z.string().min(1).max(GROK_URL_MAX).nullable().optional(),
    callbackPort: z.number().int().min(1024).max(65535).nullable().optional(),
    callbackBase: z.string().min(1).max(GROK_URL_MAX).nullable().optional(),
  })
  .strict();
export type GrokSettingsPatch = z.infer<typeof GrokSettingsPatch>;
/** Same rule as the API brain's keys (printable ASCII, no spaces). Empty clears. */
/** What the daemon keeps of the Grok Bot settings (never the key). The addresses are validated again at every use. */
export const GrokStoredSettings = z.object({
  enabled: z.boolean(),
  webhookUrl: z.string().max(GROK_URL_MAX).optional(),
  callbackPort: z.number().int().optional(),
  callbackBase: z.string().max(GROK_URL_MAX).optional(),
});

export const GrokKeyField = BrainApiKeyField;
export const GrokSendResult = z.object({ requestId: z.string().min(1).max(64), /** an answer may come back by itself */ callback: z.boolean() });
export type GrokSendResult = z.infer<typeof GrokSendResult>;
/** Metadata only: the text leaves the daemon only through `grok_read`. */
export const GrokReplyView = z.object({
  requestId: z.string().min(1).max(64),
  sentAt: z.number().int(),
  status: z.enum(['waiting', 'answered', 'expired']),
  chars: z.number().int().nonnegative().optional(),
});
export type GrokReplyView = z.infer<typeof GrokReplyView>;
export const GrokReplies = z.object({ replies: z.array(GrokReplyView).max(50) });
export type GrokReplies = z.infer<typeof GrokReplies>;
export const GrokReplyText = z.object({ text: z.string().max(8000) });
export type GrokReplyText = z.infer<typeof GrokReplyText>;

/*
 * Muse (muse.ai): optional and experimental. There is no official public API; the bridge talks to the community `muse-assistant`
 * the user installed and signed in to by themselves. Off until the user turns it on.
 */
export const MUSE_THREAD_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
export const MuseStatusView = z.object({
  enabled: z.boolean(),
  available: z.boolean(),
  loggedIn: z.boolean().optional(),
  reason: z.string().max(200).optional(),
});
export type MuseStatusView = z.infer<typeof MuseStatusView>;
export const MuseAskResult = z.object({ reply: z.string().max(8000), thread: z.string().regex(MUSE_THREAD_RE).optional() });
export type MuseAskResult = z.infer<typeof MuseAskResult>;
