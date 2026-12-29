import type { UiEffect } from '../../state/types';
import type { HudWorld, JarbasApi } from '../../../shared/ipc';
import { type PageHost, createPageHost } from '../page-host';

/**
 * What the HUD's store asks the daemon for, on open and on pushes (all in main's HUD_REQUEST_TYPES): the sessions and the
 * projects (their names), the cards waiting for a click, and the tasks. Nothing else, and nothing that changes anything.
 */
export const HUD_SYNC: ReadonlySet<UiEffect['type']> = new Set<UiEffect['type']>(['list_sessions', 'list_projects', 'list_brain_requests', 'list_permission_cards', 'list_tasks', 'bridge_waits']);

export type HudHost = PageHost & {
  /** The last "Mundo agora" from main. Kept here, subscribed as the page starts: it comes only every 5 minutes. */
  world: { subscribe(onChange: () => void): () => void; get(): HudWorld | undefined };
};

/** The HUD page's host: the sessions' recent output first (output:sync), then only HUD_SYNC. */
export function createHudHost(api: JarbasApi): HudHost {
  let world: HudWorld | undefined;
  const listeners = new Set<() => void>();
  api.on((msg) => {
    if (msg.type !== 'hud_world') return;
    world = msg.world;
    for (const l of listeners) l();
  });
  return Object.assign(createPageHost(api, { outputSync: true, sync: HUD_SYNC }), {
    world: {
      subscribe: (onChange: () => void) => {
        listeners.add(onChange);
        return () => void listeners.delete(onChange);
      },
      get: () => world,
    },
  });
}
