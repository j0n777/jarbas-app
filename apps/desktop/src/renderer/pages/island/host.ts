import type { HudWorld, JarbasApi } from '../../../shared/ipc';
import type { UiEffect } from '../../state/types';
import { createPageHost, type PageHost } from '../page-host';

export interface IslandHost extends PageHost {
  /** "Mundo agora" as main last pushed it (kept from the start: it can arrive before the view subscribes). */
  world?: { subscribe(onChange: () => void): () => void; get(): HudWorld | undefined };
}

export function createIslandHost(api: JarbasApi, opts: { sync: ReadonlySet<UiEffect['type']> }): IslandHost {
  let world: HudWorld | undefined;
  const subs = new Set<() => void>();
  api.on((msg) => {
    if (msg.type !== 'hud_world') return;
    world = msg.world;
    for (const cb of subs) cb();
  });
  return {
    ...createPageHost(api, opts),
    world: {
      subscribe: (cb) => {
        subs.add(cb);
        return () => subs.delete(cb);
      },
      get: () => world,
    },
  };
}
