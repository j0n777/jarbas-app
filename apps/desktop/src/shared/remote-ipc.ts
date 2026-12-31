import { REMOTE_DEVICES_MAX } from '@jarbas/protocol';
import { z } from 'zod';

/*
 * "Celular" (remote access): the dialog's messages, renderer <-> main only. None of them is a daemon request, so neither
 * the brain nor the voice has a path to any; only the canvas and dialogs windows may send them (windows/routing.ts).
 */
export const TailscaleState = z.enum(['missing', 'stopped', 'logged_out', 'ready']);
export type TailscaleState = z.infer<typeof TailscaleState>;

const text = z.string().max(500);
export const RemoteView = z
  .object({
    status: z.enum(['off', 'starting', 'on']),
    tailscale: z.object({ state: TailscaleState, name: z.string().max(253).optional(), https: z.boolean() }).strict(),
    /** The exact command "Ligar" runs, shown before the click. */
    command: text,
    url: z.string().max(300).optional(),
    daemon: z.boolean(),
    risk: z.boolean(),
    error: text.optional(),
    /** The Jarbas's own Serve entry is still there after "Desligar": the command that removes it. */
    undo: text.optional(),
    pairing: z
      .discriminatedUnion('step', [
        z.object({ step: z.literal('qr'), qr: z.string().max(100_000), expiresAt: z.number().int() }).strict(),
        z.object({ step: z.literal('confirm'), name: z.string().max(40), check: z.string().regex(/^\d{6}$/), expiresAt: z.number().int() }).strict(),
      ])
      .optional(),
    devices: z
      .array(z.object({ id: z.string().max(64), name: z.string().max(40), createdAt: z.number().int(), lastUsedAt: z.number().int(), push: z.boolean() }).strict())
      .max(REMOTE_DEVICES_MAX),
  })
  .strict();
export type RemoteView = z.infer<typeof RemoteView>;

export const RemoteUiMessages = [
  z.object({ type: z.literal('remote_get') }).strict(),
  z.object({ type: z.literal('remote_enable') }).strict(),
  z.object({ type: z.literal('remote_disable') }).strict(),
  z.object({ type: z.literal('remote_unserve') }).strict(),
  z.object({ type: z.literal('remote_pair_start') }).strict(),
  z.object({ type: z.literal('remote_pair_cancel') }).strict(),
  /** `check` binds the click to the phone that was on screen. */
  z.object({ type: z.literal('remote_pair_decide'), allow: z.boolean(), check: z.string().regex(/^\d{6}$/) }).strict(),
  z.object({ type: z.literal('remote_device_remove'), id: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal('remote_risk_set'), on: z.boolean() }).strict(),
] as const;
export type RemoteUiMessage = z.infer<(typeof RemoteUiMessages)[number]>;
