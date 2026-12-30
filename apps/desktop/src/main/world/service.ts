import type { HudWorld } from '../../shared/ipc';
import type { WorldRead } from './feed';

export const WORLD_FEED_MS = 5 * 60_000;

export interface WorldFeedOptions {
  read(signal: AbortSignal): Promise<WorldRead>;
  push(world: HudWorld): void;
  now?(): number;
  setTimeout?(fn: () => void, ms: number): () => void;
}

export type FeedViewer = 'hud' | 'island' | 'canvas' | 'dock';

/** The feed runs while any viewer is on: the HUD, the collapsed island, or an open canvas/dock "Mundo" view. */
export function feedDemand(feed: { start(): void; stop(): void }): (viewer: FeedViewer, onScreen: boolean) => void {
  const on = new Set<FeedViewer>();
  return (viewer, onScreen) => {
    if (onScreen) on.add(viewer);
    else on.delete(viewer);
    if (on.size > 0) feed.start();
    else feed.stop();
  };
}

/**
 * Fetches "Mundo agora" every 5 minutes, only between `start()` and `stop()` (the HUD or the island on screen, or a canvas/dock view open). The next fetch is scheduled
 * when the one before ends, so two never overlap; a failed source keeps its last good data, marked stale.
 */
export class WorldFeedService {
  readonly #o: WorldFeedOptions;
  #running = false;
  #cancel: (() => void) | undefined;
  #abort: AbortController | undefined;
  #index: WorldRead['index'];
  #world: HudWorld | undefined;
  /** When the last fetch ended (an aborted one does not count). */
  #lastAt: number | undefined;

  constructor(o: WorldFeedOptions) {
    this.#o = o;
  }

  get running(): boolean {
    return this.#running;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.resend();
    const wait = this.#lastAt === undefined ? 0 : Math.min(WORLD_FEED_MS, this.#lastAt + WORLD_FEED_MS - this.#now());
    if (wait > 0) this.#schedule(wait);
    else void this.#fetch();
  }

  stop(): void {
    this.#running = false;
    this.#cancel?.();
    this.#cancel = undefined;
    this.#abort?.abort();
    this.#abort = undefined;
  }

  /** What is held, again (the page that just loaded). */
  resend(): void {
    if (this.#world) this.#o.push(this.#world);
  }

  #now(): number {
    return this.#o.now?.() ?? Date.now();
  }

  #schedule(ms: number): void {
    const later =
      this.#o.setTimeout ??
      ((fn: () => void, delay: number) => {
        const t = setTimeout(fn, delay);
        return () => clearTimeout(t);
      });
    this.#cancel = later(() => void this.#fetch(), ms);
  }

  async #fetch(): Promise<void> {
    const abort = new AbortController();
    this.#abort = abort;
    const read = await this.#o.read(abort.signal).catch((): WorldRead => ({}));
    if (abort.signal.aborted) return;
    this.#abort = undefined;
    this.#lastAt = this.#now();
    this.#index = read.index ?? this.#index;
    this.#world = { ...this.#index, headlines: read.headlines ?? this.#world?.headlines ?? [], stale: !read.index || !read.headlines };
    this.#o.push(this.#world);
    this.#schedule(WORLD_FEED_MS);
  }
}
