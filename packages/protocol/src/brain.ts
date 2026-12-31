import { z } from 'zod';
import { ConfirmRisk } from './autonomy';
import { BRIDGE_TEXT_MAX } from './bridges';
import { PhoneView } from './permission-card';

/** Longest `objetivo` a confirmation carries. */
export const OBJECTIVE_MAX = 160;

/**
 * A confirmation the brain needs from the user before it acts. Session actions name the session; a spawn
 * (initial prompt for a preset whose prompts Jarbas cannot see) has none. The summary shows the exact text.
 */
export const BrainRequest = z
  .object({
    id: z.string().min(1).max(200),
    action: z.enum(['send_to_session', 'stop_session', 'spawn_session', 'resume_session', 'hermes_ask', 'grok_send', 'muse_ask', 'run_command', 'open_link', 'mcp_tool', 'run_skill', 'connect_mcp']),
    sessionId: z.string().min(1).max(200).optional(),
    summary: z.string().max(1000),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
    /** Visible pending number (#N, spec 3M §5.4): shared with memory proposals, never reused. */
    number: z.number().int().positive().optional(),
    /** Set when the typed text is destructive or unreadable: only a click on the card confirms it. */
    risk: ConfirmRisk.optional(),
    /** Not destructive, but not known to be read-only either: click-arming and no Enter in the UI; a bare "sim" never answers it. */
    careful: z.literal(true).optional(),
    /** The whole text of a long or multi-line message (plain text, line breaks kept), shown on the card below the summary. */
    body: z.string().max(BRIDGE_TEXT_MAX).optional(),
    /** Only a click on the card answers: the text is long, never confirmed by voice, gesture or typed text. */
    reviewOnly: z.literal(true).optional(),
    phone: PhoneView.optional(),
    /**
     * The goal the brain declared for the action ("Segundo o Jarbas: …"): one line, at most OBJECTIVE_MAX characters.
     * The brain's own words, shown as such; it never changes the risk text.
     */
    objetivo: z.string().min(1).max(OBJECTIVE_MAX).optional(),
  })
  .refine(
    (r) =>
      (r.action === 'spawn_session' || r.action === 'resume_session' || r.action === 'hermes_ask' || r.action === 'grok_send' || r.action === 'muse_ask' || r.action === 'run_command' || r.action === 'open_link' || r.action === 'mcp_tool' || r.action === 'run_skill' || r.action === 'connect_mcp') ===
      (r.sessionId === undefined),
    {
      message: 'sessionId is required for session actions and absent for spawn_session/resume_session/hermes_ask/grok_send/muse_ask/run_command/open_link/mcp_tool/run_skill/connect_mcp',
      path: ['sessionId'],
    },
  );
export type BrainRequest = z.infer<typeof BrainRequest>;

export const BrainStatus = z.enum(['idle', 'thinking', 'stopped', 'error']);
export type BrainStatus = z.infer<typeof BrainStatus>;

/**
 * The model the brain runs on (the Claude CLI's own aliases). `default` passes no `--model`: the CLI's default for the
 * user's subscription. Voice latency: the lighter models answer sooner, so the default is `sonnet`.
 */
export const BrainModel = z.enum(['sonnet', 'haiku', 'opus', 'default']);
export type BrainModel = z.infer<typeof BrainModel>;
export const DEFAULT_BRAIN_MODEL: BrainModel = 'sonnet';
