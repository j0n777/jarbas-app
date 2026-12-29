/**
 * The measured part of a bridge's error: numbers and the system's own error code, never a word the other program wrote.
 */
export const withDetail = (reason: string, detail: string | undefined): string => (detail === undefined ? reason : `${reason} (${detail})`);

/** null: killed by a signal, there is no code to show. */
export const exitDetail = (code: number | null | undefined): string | undefined => (typeof code === 'number' ? `código de saída ${code}` : undefined);

export const waited = (ms: number): string => `limite de ${Math.max(1, Math.round(ms / 1000))} s`;

/** ENOENT, EACCES…: a closed shape, so no path or message ever comes along. */
export const systemCode = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && /^E[A-Z0-9]{2,20}$/.test(code) ? `erro do sistema ${code}` : undefined;
};
