import type { HudDisplayPref, HudState, JarbasApi } from '../../shared/ipc';

/** Until main says otherwise: off, nothing known about the displays. */
export const NO_HUD: HudState = { enabled: false, display: 'auto', displays: [], visible: false, single: true };

export interface HudPrefs {
  /** The last `hud_state` main sent (the saved choice and the displays that exist now; never an optimistic value). */
  getState(): HudState;
  subscribe(cb: () => void): () => void;
  /** hud_set {enabled}: main saves it and sends `hud_state` back. */
  setEnabled(on: boolean): void;
  /** hud_set {display}: `auto` or a display id; main refuses an id that does not exist. */
  setDisplay(display: HudDisplayPref): void;
  /** hud_toggle: show/hide the panel now (2+ displays: flips the saved on/off; one display: the overlay). */
  toggle(): void;
}

/** One per page that hosts the dialogs: follows main's `hud_state` (the "Painel (HUD)" dialog). */
export function createHudPrefs(api: JarbasApi): HudPrefs {
  let state: HudState = NO_HUD;
  const subs = new Set<() => void>();
  api.on((msg) => {
    if (msg.type !== 'hud_state') return;
    state = msg.state;
    for (const cb of subs) cb();
  });
  return {
    getState: () => state,
    subscribe: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    setEnabled: (on) => api.send({ type: 'hud_set', enabled: on }),
    setDisplay: (display) => api.send({ type: 'hud_set', display }),
    toggle: () => api.send({ type: 'hud_toggle' }),
  };
}
