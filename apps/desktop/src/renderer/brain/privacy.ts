import { BRAIN_API_PROVIDERS, type BrainSettings, type RouterSettings } from '@jarbas/protocol';
import { useEffect, useState } from 'react';
import type { BrainActions } from './actions';

/** Used until (or unless) the brain settings can be read: true for every brain. */
export const BRAIN_DESTINATION_UNKNOWN = 'o cérebro que você escolheu em Menu → Capacidades → Cérebro (a Anthropic pelo Claude, ou o provedor de API configurado)';

/**
 * Where what goes into a conversation with the brain is sent, for the active brain: the Claude CLI → Anthropic, through the
 * user's own subscription; an API brain → that provider; Jev on → the OpenRouter too (its quick model). Nothing else about
 * the brain's settings is read or shown (never a key, never a model id).
 */
export function brainDestination(brain: Pick<BrainSettings, 'provider'> | undefined, router?: Pick<RouterSettings, 'enabled' | 'keySet'>): string {
  if (brain === undefined) return BRAIN_DESTINATION_UNKNOWN;
  const base =
    brain.provider === 'claude'
      ? 'a Anthropic, pela sua assinatura do Claude'
      : brain.provider === 'custom'
        ? 'o endereço de API que você configurou'
        : `${BRAIN_API_PROVIDERS[brain.provider].label}, o provedor de API que você configurou`;
  const jevOnOpenRouter = router?.enabled === true && router.keySet && brain.provider !== 'openrouter';
  return jevOnOpenRouter ? `${base}; os pedidos simples que o Jev responde vão para a OpenRouter` : base;
}

/** The active brain's destination (see brainDestination), read once from the daemon; the generic text while it loads or when it cannot be read. */
export function useBrainDestination(actions: Pick<BrainActions, 'settings' | 'routerSettings'> | undefined): string {
  const [text, setText] = useState(BRAIN_DESTINATION_UNKNOWN);
  useEffect(() => {
    if (!actions) return;
    let alive = true;
    void (async () => {
      try {
        const brain = await actions.settings();
        const router = await actions.routerSettings().catch(() => undefined);
        if (alive) setText(brainDestination(brain, router));
      } catch {
        // keep the generic text
      }
    })();
    return () => {
      alive = false;
    };
  }, [actions]);
  return text;
}
