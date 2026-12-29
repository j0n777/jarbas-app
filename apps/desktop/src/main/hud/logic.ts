import { z } from 'zod';
import { HudDisplayPref } from '../../shared/ipc';
import type { Rect } from '../windows/tiling';

/**
 * "Painel (HUD)" (Modo Jarvis, phase 2): the pure decisions. Which display the HUD fills, whether it is on, and the saved
 * choice. No Electron here (the manager reaches the screen through its own facade), so every rule runs under vitest.
 */

/** The minimum of Electron's `Display` the decisions need. */
export interface HudDisplay {
  id: number;
  bounds: Rect;
  workArea: Rect;
}

/**
 * `<userData>/hud.json`: `enabled` (absent → the default: on while a second display exists, off with one) and the display
 * (`auto`: the one that does not hold the canvas; or a display id). A desktop preference: it never goes through the daemon.
 */
export const HudPrefs = z.object({ enabled: z.boolean().optional(), display: HudDisplayPref.default('auto') }).strict();
export type HudPrefs = z.infer<typeof HudPrefs>;
export const DEFAULT_HUD_PREFS: HudPrefs = Object.freeze({ display: 'auto' }) as HudPrefs;

/** The default: on when a second display exists, off otherwise. */
export const hudDefaultEnabled = (displayCount: number): boolean => displayCount >= 2;

/** The saved on/off, or the default for this many displays. */
export const hudEnabled = (prefs: HudPrefs, displayCount: number): boolean => prefs.enabled ?? hudDefaultEnabled(displayCount);

/**
 * The display the HUD fills (2+ displays). A saved display that exists wins; else `auto`: the first display that is not
 * the one holding the canvas (the primary one when it is not). A saved display that is gone (unplugged) falls back to
 * `auto` — the HUD is never placed on a display that does not exist, so never off-screen.
 */
export function chooseHudDisplay(displays: readonly HudDisplay[], canvasDisplayId: number | undefined, pref: HudPrefs['display']): HudDisplay | undefined {
  if (displays.length === 0) return undefined;
  if (pref !== 'auto') {
    const own = displays.find((d) => d.id === pref);
    if (own) return own;
  }
  const other = displays.find((d) => d.id !== canvasDisplayId);
  return other ?? displays[0];
}

/** What the HUD window is now: nothing, a window filling a display of its own, or the single-display overlay. */
export type HudPlan = { kind: 'off' } | { kind: 'screen'; display: HudDisplay } | { kind: 'overlay'; display: HudDisplay };

/**
 * 2+ displays: the saved/default on-off decides, and the window fills the chosen display. One display: only the overlay,
 * opened by the shortcut (`overlayOpen`, never saved: the next start begins without it), over the display that has everything.
 */
export function planHud(o: { displays: readonly HudDisplay[]; primary: HudDisplay; canvasDisplayId: number | undefined; prefs: HudPrefs; overlayOpen: boolean }): HudPlan {
  if (o.displays.length >= 2) {
    if (!hudEnabled(o.prefs, o.displays.length)) return { kind: 'off' };
    const d = chooseHudDisplay(o.displays, o.canvasDisplayId, o.prefs.display);
    return d ? { kind: 'screen', display: d } : { kind: 'off' };
  }
  if (!o.overlayOpen) return { kind: 'off' };
  return { kind: 'overlay', display: o.displays[0] ?? o.primary };
}

/** Whether two plans are the same window (no re-creation needed): the same kind on the same display with the same bounds. */
export function samePlan(a: HudPlan, b: HudPlan): boolean {
  if (a.kind === 'off' || b.kind === 'off') return a.kind === b.kind;
  const r = (x: Rect, y: Rect) => x.x === y.x && x.y === y.y && x.w === y.w && x.h === y.h;
  return a.kind === b.kind && a.display.id === b.display.id && r(a.display.bounds, b.display.bounds);
}

/** A readable name for a display in the dialog's list ("Tela 2 · 1680×1050 (principal)"). */
export function displayLabel(d: HudDisplay, index: number, primary: boolean): string {
  return `Tela ${index + 1} · ${d.bounds.w}×${d.bounds.h}${primary ? ' (principal)' : ''}`;
}
