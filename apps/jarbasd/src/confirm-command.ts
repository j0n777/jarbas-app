import { foldText } from '@jarbas/core';

/** The user's typed answer to pending item #id (spec 3M §5.4). `destructive`: the long form `confirmo N destrutivo`. */
export interface ConfirmCommand {
  approve: boolean;
  id: number;
  destructive: boolean;
  /** `permite`: no number (id 0); allows the one open permission card without risk. */
  permit?: true;
  /**
   * A bare "sim" / "pode" / "confirma" / "confirmo" / "manda ver" (or "não" / "recusa" / "cancela" / "recuso"): no number
   * (id 0). The daemon applies it only when exactly ONE brain request or permission card is open and it has no risk;
   * with none it is ordinary conversation, with two or more the number is required.
   */
  bare?: true;
}

const MAX_LENGTH = 64;
const DIGITS = /^\d{1,4}$/;
const SPACES = /\s+/;
const PERMIT = /^ *permite[.!?…]* *$/;
const BARE_YES: ReadonlySet<string> = new Set(['sim', 'pode', 'confirma', 'confirmo', 'manda ver']);
const BARE_NO: ReadonlySet<string> = new Set(['nao', 'recusa', 'cancela', 'recuso']);
const BARE_STOPS = /[.!?…]+$/;

/**
 * `confirmo 7` / `recuso #7` / `confirmo 7 destrutivo` typed by the user (case and accents ignored), token by token:
 * anything else — extra words, other digits, invisible prefixes — is not a command (it goes to the brain).
 * Only 1–4 ASCII digits: an item numbered above 9999 can only be answered by a click.
 */
export function parseConfirmCommand(text: string): ConfirmCommand | undefined {
  if (text.length > MAX_LENGTH) return undefined;
  const folded = foldText(text);
  // "permite": ASCII spaces and a final stop only (no NBSP, no invisible marks)
  if (PERMIT.test(folded)) return { approve: true, id: 0, destructive: false, permit: true };
  const bare = bareAnswer(folded);
  if (bare !== undefined) return { approve: bare, id: 0, destructive: false, bare: true };
  const parts = folded.trim().split(SPACES);
  if (parts.length < 2 || parts.length > 3) return undefined;
  const [verb, number, extra] = parts as [string, string, string | undefined];
  if (verb !== 'confirmo' && verb !== 'recuso') return undefined;
  const digits = number.startsWith('#') ? number.slice(1) : number;
  if (!DIGITS.test(digits)) return undefined;
  const id = Number(digits);
  if (id < 1) return undefined;
  if (extra !== undefined && extra !== 'destrutivo') return undefined;
  return { approve: verb === 'confirmo', id, destructive: extra === 'destrutivo' };
}

/** The folded text is exactly one of the bare yes/no words (ASCII spaces, one optional final stop), or undefined. */
function bareAnswer(folded: string): boolean | undefined {
  const body = folded.replace(BARE_STOPS, '').replace(/^ +| +$/g, '');
  if (BARE_YES.has(body)) return true;
  if (BARE_NO.has(body)) return false;
  return undefined;
}
