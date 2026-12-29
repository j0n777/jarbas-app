/**
 * Context window (tokens) of the model the brain runs on, to decide when a conversation is due for rotation.
 * The `[1m]` suffix (the CLI's marker for the 1M-token variant) wins; otherwise the first matching id prefix; the
 * default (200 000) covers unknown or missing ids, which only makes the rotation earlier, never later.
 */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

const WINDOW_BY_PREFIX: readonly (readonly [prefix: string, tokens: number])[] = [
  ['claude-', 200_000],
  ['opus', 200_000],
  ['sonnet', 200_000],
  ['haiku', 200_000],
];

/** An id that no prefix matches (and no `[1m]`) is "unknown": `unknownWindow` applies (default 200 000; the custom API brain passes a smaller one). */
export function contextWindowForModel(model: string | undefined, unknownWindow: number = DEFAULT_CONTEXT_WINDOW): number {
  if (model === undefined) return DEFAULT_CONTEXT_WINDOW;
  const id = model.trim().toLowerCase();
  if (/\[1m\]$/.test(id)) return 1_000_000;
  for (const [prefix, tokens] of WINDOW_BY_PREFIX) if (id.startsWith(prefix)) return tokens;
  return unknownWindow;
}
