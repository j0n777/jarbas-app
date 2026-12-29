import type { ReactorState } from './model';

/**
 * The Jarbas "reactor": a glowing ring (pure SVG + CSS, no canvas). The state only changes `data-state`; the
 * animations live in dock.css (idle dim, listening pulse, thinking rotation, speaking wave, error red tint) and are
 * switched off under `prefers-reduced-motion`.
 */
export function Reactor({ state, size = 34 }: { state: ReactorState | 'confirm'; size?: number }) {
  return (
    <span className="jd-reactor" data-state={state} style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 40 40" width={size} height={size} focusable="false">
        {/* speaking: expanding ripples */}
        <circle className="jd-r-wave" cx="20" cy="20" r="13" />
        <circle className="jd-r-wave jd-r-wave2" cx="20" cy="20" r="13" />
        {/* outer dashed ring (rotates while thinking) */}
        <g className="jd-r-spin">
          <circle className="jd-r-dash" cx="20" cy="20" r="18" />
          <circle className="jd-r-arc" cx="20" cy="20" r="18" />
        </g>
        {/* main ring with segments, like an arc reactor */}
        <circle className="jd-r-ring" cx="20" cy="20" r="13" />
        <circle className="jd-r-seg" cx="20" cy="20" r="10" />
        <circle className="jd-r-core" cx="20" cy="20" r="6" />
      </svg>
    </span>
  );
}
