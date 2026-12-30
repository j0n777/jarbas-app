import type { AppearanceMode, Effects3D, JarbasApi } from '../../shared/ipc';
import './appearance.css';

export interface AppearanceSnapshot {
  /** The saved mode (main's `appearance` message; never an optimistic value). */
  mode: AppearanceMode;
  /** "Fechar a janela mantém o Jarbas rodando" (the saved value; on until main says otherwise). */
  closeToTray: boolean;
  /** "Motor do computador": `jarbas` until main says otherwise. */
  pcEngine: 'jarbas' | 'windows-mcp';
  /** "Efeitos 3D" of the orb (the saved value; `ligado` until main says otherwise). */
  effects3d: Effects3D;
  /** "Minimizar recolhe para a ilha" (the saved value; on until main says otherwise). */
  islandOnMinimize: boolean;
}

export interface Appearance {
  getState(): AppearanceSnapshot;
  subscribe(cb: () => void): () => void;
  /** mode_set: main saves, audits and swaps the windows at runtime (or sends the saved value back when refused). */
  setMode(mode: AppearanceMode): void;
  /** close_to_tray_set: main saves it and sends `appearance` back. */
  setCloseToTray(on: boolean): void;
  /** pc_engine_set: main saves it and sends `appearance` back. */
  setPcEngine(engine: 'jarbas' | 'windows-mcp'): void;
  /** effects3d_set: main saves it and sends `appearance` back. */
  setEffects3d(mode: Effects3D): void;
  /** island_on_minimize_set: main saves it and sends `appearance` back. */
  setIslandOnMinimize(on: boolean): void;
}

/** One per page: follows main's `appearance` message (the Voz dialog's radios, the dock's "Canvas" button). */
export function createAppearance(api: JarbasApi): Appearance {
  let state: AppearanceSnapshot = { mode: 'canvas', closeToTray: true, pcEngine: 'jarbas', effects3d: 'ligado', islandOnMinimize: true };
  const subs = new Set<() => void>();
  api.on((msg) => {
    if (msg.type !== 'appearance') return;
    state = { mode: msg.mode, closeToTray: msg.closeToTray ?? state.closeToTray, pcEngine: msg.pcEngine ?? state.pcEngine, effects3d: msg.effects3d ?? state.effects3d, islandOnMinimize: msg.islandOnMinimize ?? state.islandOnMinimize };
    for (const cb of subs) cb();
  });
  return {
    getState: () => state,
    subscribe: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    setMode: (mode) => api.send({ type: 'mode_set', mode }),
    setCloseToTray: (on) => api.send({ type: 'close_to_tray_set', on }),
    setPcEngine: (engine) => api.send({ type: 'pc_engine_set', engine }),
    setEffects3d: (mode) => api.send({ type: 'effects3d_set', mode }),
    setIslandOnMinimize: (on) => api.send({ type: 'island_on_minimize_set', on }),
  };
}
