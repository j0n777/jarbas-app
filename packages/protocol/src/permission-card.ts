import { z } from 'zod';
import { ConfirmRisk } from './autonomy';

/**
 * Permission cards (plan permissoes, Task 6). A card is the Jarbas asking, in its own UI, what the Claude Code terminal
 * would ask. `summary` and `title` come from the session: untrusted text, shown as plain text. The client answers with a
 * `decision` only, never with the text of a rule: the daemon recomputes what to store.
 */
export const PermissionStyle = z.enum(['decide', 'balanced', 'auto']);
export type PermissionStyle = z.infer<typeof PermissionStyle>;

export const LearnedKind = z.enum(['command_exact', 'command_prefix', 'tool_domain', 'mcp_tool']);

/** What a click on "Sempre" would teach (label = the daemon's own text; never typed by the client). */
export const LearnOffer = z.object({ kind: LearnedKind, label: z.string().max(200) }).strict();
export type LearnOffer = z.infer<typeof LearnOffer>;

/** Longest body a phone is shown; a longer one is cut and can only be approved on the PC. */
export const PHONE_BODY_MAX = 8000;
/** The whole request, as remote clients get it (list and push) and nobody else. */
export const PhoneView = z.object({ mayApprove: z.boolean(), body: z.string().max(PHONE_BODY_MAX), truncated: z.boolean() }).strict();
export type PhoneView = z.infer<typeof PhoneView>;

export const PermissionCard = z
  .object({
    phone: PhoneView.optional(),
    id: z.string().min(1).max(200),
    number: z.number().int().positive(),
    sessionId: z.string(),
    tool: z.string().min(1).max(128),
    /** The command or tool input as the session sent it. UNTRUSTED. */
    summary: z.string().max(1000),
    /** The session's title. UNTRUSTED. */
    title: z.string().max(200).optional(),
    /** Destructive / unreadable: only "Permitir uma vez" or "Recusar" by click. */
    risk: ConfirmRisk.optional(),
    /** Not destructive, but not known to be read-only either: click-arming and no Enter in the UI; a bare "sim" never answers it. */
    careful: z.literal(true).optional(),
    /**
     * What Jarbas says about the card: the daemon's own classification, never text of the session. `voice`: `yes` any
     * spoken yes allows it once; `phrase` only "autorizo o pedido N"; `click` the voice never allows it.
     */
    spoken: z
      .object({ agent: z.enum(['claude', 'codex', 'antigravity', 'opencode']), asks: z.string().min(1).max(160), voice: z.enum(['yes', 'phrase', 'click']), unknown: z.literal(true).optional() })
      .strict()
      .optional(),
    learn: z.object({ exact: LearnOffer, prefix: LearnOffer.optional() }).strict().optional(),
    style: PermissionStyle,
    createdAt: z.number().int(),
    expiresAt: z.number().int(),
  })
  .strict();
export type PermissionCard = z.infer<typeof PermissionCard>;

export const AnswerDecision = z.enum(['once', 'always_exact', 'always_prefix', 'deny']);
export type AnswerDecision = z.infer<typeof AnswerDecision>;

export const CardOutcomeWire = z.enum(['allow', 'deny', 'timeout', 'cancelled']);
