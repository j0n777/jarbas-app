/**
 * Plan 3E: what the aura shows, shared by main (WindowManager) and the aura page. Schema-free on purpose (types only):
 * the aura page imports this and must not pull zod or the protocol schemas into its bundle.
 */
import type { MicState, VoicePhase } from '@jarbas/protocol';

export type AuraClass = 'off' | 'watching' | 'listening' | 'thinking' | 'speaking' | 'error';

/** The aura window exists only while the voice is on and not muted (spec §2: hidden = zero cost). */
export function auraVisible(s: { phase: VoicePhase; mic: MicState }): boolean {
  return s.phase !== 'off' && s.mic !== 'off';
}

/** What the aura draws (the page maps it to CSS): the phase wins over the mic; a mic that is merely watching is faint. */
export function auraClass(s: { phase: VoicePhase; mic: MicState }): AuraClass {
  if (!auraVisible(s)) return 'off';
  if (s.phase === 'listening' || s.phase === 'thinking' || s.phase === 'speaking' || s.phase === 'error') return s.phase;
  return 'watching';
}
