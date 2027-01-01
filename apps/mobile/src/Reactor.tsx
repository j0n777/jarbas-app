import { ArcReactor } from '../../desktop/src/renderer/hud-kit/ArcReactor';

export type Tone = 'idle' | 'speaking' | 'attention' | 'error' | 'muted';

/** The desktop island's arc reactor; the colour is the state, as there. Decorative: the state is always written too. */
export function Reactor({ tone, size }: { tone: Tone; size: number }) {
  return (
    <span className="reactor" data-tone={tone}>
      <ArcReactor size={size} />
    </span>
  );
}
