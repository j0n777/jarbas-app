import { type AuraClass, auraClass } from '../../../shared/aura-class';
import type { AuraState } from '../../../shared/aura-ipc';

/** How long the wake flash class stays (matches the CSS animation). */
export const WAKE_MS = 600;

export interface AuraView {
  state: AuraClass;
  phase: AuraState['phase'];
  mic: AuraState['mic'];
  /** Just woke (entered `listening` from rest): flash once. */
  wake: boolean;
}

/** Phases a `listening` after which counts as a wake; a follow-up turn (speaking/thinking → listening) does not. */
const REST: ReadonlySet<AuraState['phase']> = new Set(['sleeping', 'off', 'error']);

/** The next view from the previous one and main's state (pure). */
export function auraUpdate(prev: AuraView | undefined, s: Pick<AuraState, 'phase' | 'mic'>): AuraView {
  return { state: auraClass(s), phase: s.phase, mic: s.mic, wake: s.phase === 'listening' && (prev === undefined || REST.has(prev.phase)) };
}

let wakeTimer: ReturnType<typeof setTimeout> | undefined;

/** Attributes and one class on the root — the aura never has text (spec §4). */
export function applyAura(root: HTMLElement, view: AuraView): void {
  root.dataset.state = view.state;
  root.dataset.phase = view.phase;
  root.dataset.mic = view.mic;
  if (!view.wake) return;
  // re-trigger the flash animation even when the class is still there from a previous wake
  root.classList.remove('is-wake');
  void root.offsetWidth;
  root.classList.add('is-wake');
  clearTimeout(wakeTimer);
  wakeTimer = setTimeout(() => root.classList.remove('is-wake'), WAKE_MS);
}
