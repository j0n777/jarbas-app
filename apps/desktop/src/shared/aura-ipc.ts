/**
 * Plan 3E: the aura window's channel (spec §4). One direction only, main → aura: the voice phase and the mic state,
 * nothing else — no text (never `heard`/`partial`), nothing from the daemon. The aura preload exposes `on` only.
 *
 * Never import Node or Electron modules here: the aura preload bundles this file into a sandboxed script.
 */
import { MicState, VoicePhase } from '@jarbas/protocol';
import { z } from 'zod';

export const IPC_MAIN_TO_AURA = 'jarbas:aura:m2a';

export const AuraState = z.object({ type: z.literal('aura_state'), phase: VoicePhase, mic: MicState }).strict();
export type AuraState = z.infer<typeof AuraState>;

/** What the aura preload exposes as `window.jarbasAura`: a read-only subscription. */
export interface AuraApi {
  on(cb: (state: AuraState) => void): () => void;
}

/** The state → class mapping lives in a schema-free module (the aura page imports it without zod). */
export { type AuraClass, auraClass, auraVisible } from './aura-class';
