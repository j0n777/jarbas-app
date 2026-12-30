import type { RendererToMainInput } from '../../../shared/ipc';

/** The dock_resize schema's bounds (shared/ipc.ts). */
export const DOCK_W = { min: 200, max: 4000 } as const;
export const DOCK_H = { min: 44, max: 900 } as const;

const clamp = (v: number, lo: number, hi: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : v > 0 ? hi : lo);

/** The bar's fixed height (dock-bar.css `.jk-bar`). */
export const DOCK_BAR_H = 44;

/** What dockContentSize reads from the page (element-shaped so a test can feed fake sizes). */
export interface DockParts {
  bar: { offsetWidth: number; scrollWidth: number };
  /** The open Menu's area (it drops below the bar, in the flow); null while closed. */
  menu: { offsetHeight: number } | null;
  cards: { offsetHeight: number; clientHeight: number; scrollHeight: number } | null;
  /** The expanded orb under the bar (in the flow); absent/null while it is the small idle orb in the bar. */
  orb?: { offsetHeight: number } | null;
  /** The "Computador" bar under the bar (in the flow); absent/null while hidden. */
  pc?: { offsetHeight: number } | null;
  /** The bridge wait status under the bar (in the flow); no height while nothing is waited for. */
  wait?: { offsetHeight: number } | null;
  /** The quick panel under the bar; absent/null while closed. */
  hub?: { offsetHeight: number; offsetWidth: number } | null;
}

/**
 * The dock's intrinsic size, never the one the current window imposes: the root may not exceed the viewport, hence
 * the bar counts with its overflowing content (scrollWidth), the open Menu with its height, and the cards with their
 * full border-box height (their box is capped at the viewport). Main clamps the result to the work area; neither the
 * menu nor the cards drive the width (they stretch to the bar's).
 */
export function dockContentSize({ bar, menu, cards, orb, pc, wait, hub }: DockParts): { width: number; height: number } {
  // the cards' border box with its content unclipped: offsetHeight includes the borders (and any scrollbar), and the
  // hidden part is what scrollHeight has beyond clientHeight — scrollHeight alone is 1px short (the bottom border)
  const cardsH = cards ? cards.offsetHeight + cards.scrollHeight - cards.clientHeight : 0;
  return { width: Math.max(bar.offsetWidth, bar.scrollWidth, hub ? hub.offsetWidth : 0), height: DOCK_BAR_H + (hub ? hub.offsetHeight : 0) + (wait ? wait.offsetHeight : 0) + (pc ? pc.offsetHeight : 0) + (orb ? orb.offsetHeight : 0) + (menu ? menu.offsetHeight : 0) + cardsH };
}

/** The dock page's content size as main needs it: the window follows the content (spec §2: "largura por conteúdo"). */
export function dockResizeOf(size: { width: number; height: number }): Extract<RendererToMainInput, { type: 'dock_resize' }> {
  return { type: 'dock_resize', width: clamp(size.width, DOCK_W.min, DOCK_W.max), height: clamp(size.height, DOCK_H.min, DOCK_H.max) };
}
