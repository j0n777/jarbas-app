import type { ReactorState } from '../dock/model';

/**
 * Whether the canvas shows "Nenhuma sessão aberta" (and its "Nova sessão" button): only on an empty, listed, laid-out
 * canvas, and never while the 3D core / reactor stage is up (listening, thinking, speaking, error) or a card waits for
 * a click (the core is amber) — the text would show through behind it.
 */
export function emptyStateVisible(o: { layoutReady: boolean; listed: boolean; sessions: number; browser: boolean; reactor: ReactorState; pendingCards: number }): boolean {
  return o.layoutReady && o.listed && o.sessions === 0 && !o.browser && o.reactor === 'idle' && o.pendingCards === 0;
}
