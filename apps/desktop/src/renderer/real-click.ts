import type { MouseEvent } from 'react';

/**
 * A destructive confirm acts only on a real single mouse click: not a keyboard "click" (Enter/Space, `detail` 0), not
 * the second click of a double-click (`detail` 2, e.g. on the menu item that put this button under the pointer), and
 * — when `trustedOnly` — not a synthetic event (`isTrusted` false). UX only: the daemon validates every request again.
 */
export function isRealClick(e: MouseEvent, trustedOnly: boolean): boolean {
  return e.detail === 1 && (!trustedOnly || e.nativeEvent.isTrusted);
}

/**
 * For actions that are not destructive but still must come from the user (opening the login terminal, consenting to the
 * index): a mouse click or a keyboard activation (`detail` 0 or 1), never the second click of a double-click and — when
 * `trustedOnly` — never a synthetic event. Keeps the tutorial usable without a mouse.
 */
export function isUserActivation(e: MouseEvent, trustedOnly: boolean): boolean {
  return e.detail <= 1 && (!trustedOnly || e.nativeEvent.isTrusted);
}
