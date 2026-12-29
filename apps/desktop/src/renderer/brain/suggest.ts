import type { BrainApiProviderId } from '@jarbas/protocol';

/**
 * The model to prefill after a successful Testar with an empty model field: always one the provider really lists (never invented).
 * OpenRouter lists hundreds, so it prefers a Claude Sonnet or a GPT id when the list has one; anywhere else the first listed.
 */
export function suggestModel(provider: BrainApiProviderId, models: readonly string[]): string | undefined {
  if (models.length === 0) return undefined;
  if (provider === 'openrouter') {
    const preferred = models.find((m) => /^anthropic\/claude-sonnet/.test(m)) ?? models.find((m) => /^openai\/gpt-/.test(m));
    if (preferred !== undefined) return preferred;
  }
  return models[0];
}

/** An address that is the user's own computer (a key is not needed there). */
export const isLocalAddress = (url: string): boolean => /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url.trim());

/** What keeps an API provider from being the active brain, as the daemon judges it (model, address, key); undefined = ready. */
export function missingForUse(provider: BrainApiProviderId, o: { model: string; keySet: boolean; customUrl: string }): 'modelo' | 'chave' | 'endereço' | undefined {
  if (provider === 'custom' && o.customUrl.trim() === '') return 'endereço';
  if (o.model.trim() === '') return 'modelo';
  if (!o.keySet && !(provider === 'custom' && isLocalAddress(o.customUrl))) return 'chave';
  return undefined;
}
