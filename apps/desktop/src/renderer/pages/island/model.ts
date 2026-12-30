import type { ReactorState } from '../../dock/model';

/*
 * The island's state model: what the page shows and how big the pill is. Pure (vitest). The window around it is main's
 * (main/windows/island.ts): a fixed width, taller only for a card.
 */

export type IslandMode = 'rest' | 'controls' | 'active' | 'routine' | 'attention';

export interface IslandInput {
  /** A card or a notice waits for the user. */
  attention: boolean;
  /** The running routine's name. */
  routine?: string | undefined;
  /** Listening, transcribing, thinking or speaking (or the grace time after it, or a fresh error). */
  active: boolean;
  /** The pointer is over the pill, or the keyboard focus is inside it. */
  hover: boolean;
}

export interface IslandView {
  mode: IslandMode;
  /** The quick controls row is shown (hover or focus; a card has its own buttons). */
  controls: boolean;
  width: number;
  /** Undefined: as tall as its content (the card). */
  height: number | undefined;
}

export const ISLAND_SIZE = {
  rest: { width: 120, height: 28 },
  controls: { width: 320, height: 44 },
  active: { width: 420, height: 64 },
  routine: { width: 320, height: 44 },
  attention: { width: 440, height: undefined },
} as const satisfies Record<IslandMode, { width: number; height: number | undefined }>;
/** The controls row under an active or routine pill. */
export const CONTROLS_ROW_H = 36;

export function islandView({ attention, routine, active, hover }: IslandInput): IslandView {
  const mode: IslandMode = attention ? 'attention' : routine !== undefined ? 'routine' : active ? 'active' : hover ? 'controls' : 'rest';
  const controls = hover && mode !== 'attention';
  const size = ISLAND_SIZE[mode];
  // under a caption or a routine the controls are a second row, as wide as the widest of the two
  const extra = controls && mode !== 'controls';
  return { mode, controls, width: extra ? Math.max(size.width, ISLAND_SIZE.controls.width) : size.width, height: extra && size.height !== undefined ? size.height + CONTROLS_ROW_H : size.height };
}
