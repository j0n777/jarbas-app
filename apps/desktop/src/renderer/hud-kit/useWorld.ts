import { useEffect, useState } from 'react';
import type { HudWorld, JarbasApi } from '../../shared/ipc';

/** What main pushed last in this page, so reopening the view shows it at once. */
let last: HudWorld | undefined;

/**
 * "Mundo agora" for the canvas and the dock: main is told the view is open (`world_watch`) and fetches only while some view
 * is; a hidden window is not looking.
 */
export function useWorld(api: JarbasApi | undefined, hidden: boolean): HudWorld | undefined {
  const [world, setWorld] = useState(last);
  useEffect(() => {
    if (!api || hidden) return;
    const off = api.on((msg) => {
      if (msg.type !== 'hud_world') return;
      last = msg.world;
      setWorld(msg.world);
    });
    api.send({ type: 'world_watch', on: true });
    return () => {
      off();
      api.send({ type: 'world_watch', on: false });
    };
  }, [api, hidden]);
  return world;
}
