import { useEffect } from 'react';
import type { JarbasApi } from '../../shared/ipc';

/** The Menu's global shortcut (main → `open_menu`) reaches the island/dock through this window event. */
export const OPEN_MENU_EVENT = 'jarbas:open-menu';

/** Page entry: forwards main's `open_menu` as the window event. Returns the unsubscribe. */
export function forwardOpenMenu(api: JarbasApi): () => void {
  return api.on((msg) => {
    if (msg.type === 'open_menu') window.dispatchEvent(new Event(OPEN_MENU_EVENT));
  });
}

/** The host (island or dock) opens its Menu when the shortcut fires. */
export function useOpenMenuEvent(open: () => void): void {
  useEffect(() => {
    window.addEventListener(OPEN_MENU_EVENT, open);
    return () => window.removeEventListener(OPEN_MENU_EVENT, open);
  }, [open]);
}
