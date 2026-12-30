import { useEffect, useRef, useState } from 'react';
import type { ReactorState } from '../../dock/model';

const BARS = 36;
const rest = (): number[] => Array<number>(BARS).fill(0);

/**
 * The voice waveform. Listening: the last levels of the real microphone, newest at the right. Speaking and thinking have no
 * level to show: a CSS sweep says the Jarbas is busy.
 */
export function Wave({ state, level }: { state: ReactorState; level: number | undefined }) {
  const [history, setHistory] = useState<readonly number[]>(rest);
  const last = useRef<ReactorState>(state);
  useEffect(() => {
    if (state !== 'listening') {
      if (last.current === 'listening') setHistory(rest());
    } else if (level !== undefined) setHistory((h) => [...h.slice(1), level]);
    last.current = state;
  }, [state, level]);
  return (
    <span className="ip-level" data-state={state} aria-hidden="true">
      {history.map((v, i) => (
        <i key={i} style={state === 'listening' ? { transform: `scaleY(${Math.min(1, Math.max(0.1, v)).toFixed(2)})` } : { animationDelay: `${-i * 60}ms` }} />
      ))}
    </span>
  );
}
